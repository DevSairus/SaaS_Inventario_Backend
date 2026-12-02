'use strict';

// Consultorio oftálmico, Fase 2 — atención clínica. Ver services/ophthalmic/encounters.service.js.
//
//   oc_professionals        perfil profesional de un usuario (optómetra u
//                           oftalmólogo): documento (va al RIPS), registro
//                           profesional y firma. Solo quien tiene perfil
//                           activo firma historias clínicas y fórmulas.
//   oc_encounters           la atención: contenedor editable mientras es
//                           borrador (draft_content) y datos RIPS de la
//                           consulta. Al firmar pasa a 'firmada'; se puede
//                           anular con motivo, nunca borrar.
//   oc_clinical_records     historia clínica FIRMADA, de solo inserción: cada
//                           corrección es una versión nueva con motivo. Lleva
//                           la plantilla y versión con que se diligenció, el
//                           hash del contenido encadenado al de la versión
//                           anterior y la foto del profesional que firmó.
//   oc_prescriptions        fórmula (RX-000001) con el contenido del art. 17
//                           del Decreto 1030 de 2007. Inmutable.
//   oc_exam_orders          órdenes de ayudas diagnósticas con su resultado
//                           (los archivos van en attachments, entity_type
//                           'oc_exam_order').
//   oc_document_annulments  anulación de un documento inmutable (fórmula):
//                           motivo, quién y cuándo. Inmutable.
//
// Inmutabilidad en la base de datos: el trigger oc_forbid_change impide
// UPDATE y DELETE en oc_clinical_records, oc_prescriptions y
// oc_document_annulments. DELETE solo pasa cuando la empresa ya no existe
// (borrado en cascada desde public.tenants) o con la variable de sesión
// pitbox.allow_clinical_delete = 'on' (reset de entrega, ver
// scripts/resetTenantForDelivery.js).
//
// Sin calificar con esquema: migrateAllTenantSchemas corre esto con el
// search_path de cada tenant. to_regclass porque también corre en `public`.

module.exports = {
  up: async (queryInterface) => {
    await queryInterface.sequelize.query(`
      DO $$ BEGIN
        IF to_regclass('oc_patients') IS NOT NULL AND to_regclass('oc_appointments') IS NOT NULL THEN
          CREATE TABLE IF NOT EXISTS oc_professionals (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            tenant_id UUID NOT NULL REFERENCES "public"."tenants"(id) ON DELETE CASCADE ON UPDATE CASCADE,
            user_id UUID NOT NULL REFERENCES "public"."users"(id) ON DELETE CASCADE,
            profession VARCHAR(20) NOT NULL CHECK (profession IN ('optometrist', 'ophthalmologist')),
            document_type VARCHAR(2) NOT NULL,
            document_number VARCHAR(20) NOT NULL,
            registration_number VARCHAR(50) NOT NULL,
            specialty VARCHAR(100),
            signature_image TEXT,
            is_active BOOLEAN NOT NULL DEFAULT true,
            created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
          );
          CREATE UNIQUE INDEX IF NOT EXISTS uq_oc_professionals_user ON oc_professionals (tenant_id, user_id);

          CREATE TABLE IF NOT EXISTS oc_encounters (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            tenant_id UUID NOT NULL REFERENCES "public"."tenants"(id) ON DELETE CASCADE ON UPDATE CASCADE,
            branch_id UUID NOT NULL REFERENCES branches(id) ON DELETE RESTRICT ON UPDATE CASCADE,
            patient_id UUID NOT NULL REFERENCES oc_patients(id) ON DELETE RESTRICT ON UPDATE CASCADE,
            appointment_id UUID REFERENCES oc_appointments(id) ON DELETE SET NULL ON UPDATE CASCADE,
            professional_id UUID NOT NULL REFERENCES "public"."users"(id) ON DELETE RESTRICT,
            encounter_type VARCHAR(30) NOT NULL,
            template_key VARCHAR(40) NOT NULL,
            template_version INTEGER NOT NULL,
            started_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
            status VARCHAR(10) NOT NULL DEFAULT 'borrador' CHECK (status IN ('borrador', 'firmada', 'anulada')),
            draft_content JSONB NOT NULL DEFAULT '{}'::jsonb,
            draft_rips JSONB NOT NULL DEFAULT '{}'::jsonb,
            user_type VARCHAR(2),
            payer_type VARCHAR(30),
            payer_name VARCHAR(150),
            current_version INTEGER NOT NULL DEFAULT 0,
            signed_at TIMESTAMP WITH TIME ZONE,
            annulled_at TIMESTAMP WITH TIME ZONE,
            annulled_by UUID REFERENCES "public"."users"(id) ON DELETE SET NULL,
            annulled_reason VARCHAR(500),
            created_by UUID REFERENCES "public"."users"(id) ON DELETE SET NULL,
            created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
          );
          CREATE UNIQUE INDEX IF NOT EXISTS uq_oc_encounters_appointment ON oc_encounters (appointment_id) WHERE appointment_id IS NOT NULL AND status <> 'anulada';
          CREATE INDEX IF NOT EXISTS idx_oc_encounters_patient ON oc_encounters (patient_id, started_at DESC);

          CREATE TABLE IF NOT EXISTS oc_clinical_records (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            tenant_id UUID NOT NULL REFERENCES "public"."tenants"(id) ON DELETE CASCADE ON UPDATE CASCADE,
            encounter_id UUID NOT NULL REFERENCES oc_encounters(id) ON DELETE RESTRICT,
            patient_id UUID NOT NULL REFERENCES oc_patients(id) ON DELETE RESTRICT,
            version INTEGER NOT NULL,
            template_key VARCHAR(40) NOT NULL,
            template_version INTEGER NOT NULL,
            content JSONB NOT NULL,
            rips JSONB NOT NULL,
            correction_reason VARCHAR(500),
            signed_by UUID NOT NULL REFERENCES "public"."users"(id) ON DELETE RESTRICT,
            signed_at TIMESTAMP WITH TIME ZONE NOT NULL,
            professional_snapshot JSONB NOT NULL,
            previous_hash VARCHAR(64),
            content_hash VARCHAR(64) NOT NULL,
            created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
          );
          CREATE UNIQUE INDEX IF NOT EXISTS uq_oc_clinical_records_version ON oc_clinical_records (encounter_id, version);
          CREATE INDEX IF NOT EXISTS idx_oc_clinical_records_patient ON oc_clinical_records (patient_id, signed_at DESC);

          CREATE TABLE IF NOT EXISTS oc_prescriptions (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            tenant_id UUID NOT NULL REFERENCES "public"."tenants"(id) ON DELETE CASCADE ON UPDATE CASCADE,
            number VARCHAR(20) NOT NULL,
            encounter_id UUID NOT NULL REFERENCES oc_encounters(id) ON DELETE RESTRICT,
            clinical_record_id UUID NOT NULL REFERENCES oc_clinical_records(id) ON DELETE RESTRICT,
            patient_id UUID NOT NULL REFERENCES oc_patients(id) ON DELETE RESTRICT,
            branch_id UUID NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
            kind VARCHAR(20) NOT NULL CHECK (kind IN ('gafas', 'lentes_contacto')),
            data JSONB NOT NULL,
            valid_until DATE NOT NULL,
            issued_by UUID NOT NULL REFERENCES "public"."users"(id) ON DELETE RESTRICT,
            issued_at TIMESTAMP WITH TIME ZONE NOT NULL,
            professional_snapshot JSONB NOT NULL,
            provider_snapshot JSONB NOT NULL,
            patient_snapshot JSONB NOT NULL,
            content_hash VARCHAR(64) NOT NULL,
            created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
          );
          CREATE UNIQUE INDEX IF NOT EXISTS uq_oc_prescriptions_number ON oc_prescriptions (tenant_id, number);
          CREATE INDEX IF NOT EXISTS idx_oc_prescriptions_patient ON oc_prescriptions (patient_id, issued_at DESC);

          CREATE TABLE IF NOT EXISTS oc_exam_orders (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            tenant_id UUID NOT NULL REFERENCES "public"."tenants"(id) ON DELETE CASCADE ON UPDATE CASCADE,
            encounter_id UUID NOT NULL REFERENCES oc_encounters(id) ON DELETE RESTRICT,
            patient_id UUID NOT NULL REFERENCES oc_patients(id) ON DELETE RESTRICT,
            exam_type VARCHAR(30) NOT NULL,
            exam_name VARCHAR(150),
            cups_code VARCHAR(10),
            eye VARCHAR(2) NOT NULL DEFAULT 'AO' CHECK (eye IN ('OD', 'OI', 'AO')),
            indication TEXT,
            status VARCHAR(15) NOT NULL DEFAULT 'ordenada' CHECK (status IN ('ordenada', 'con_resultado', 'anulada')),
            result_text TEXT,
            result_at TIMESTAMP WITH TIME ZONE,
            result_by UUID REFERENCES "public"."users"(id) ON DELETE SET NULL,
            ordered_by UUID REFERENCES "public"."users"(id) ON DELETE SET NULL,
            created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
          );
          CREATE INDEX IF NOT EXISTS idx_oc_exam_orders_encounter ON oc_exam_orders (encounter_id);
          CREATE INDEX IF NOT EXISTS idx_oc_exam_orders_patient ON oc_exam_orders (patient_id, created_at DESC);

          CREATE TABLE IF NOT EXISTS oc_document_annulments (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            tenant_id UUID NOT NULL REFERENCES "public"."tenants"(id) ON DELETE CASCADE ON UPDATE CASCADE,
            entity_type VARCHAR(30) NOT NULL,
            entity_id UUID NOT NULL,
            reason VARCHAR(500) NOT NULL,
            annulled_by UUID NOT NULL REFERENCES "public"."users"(id) ON DELETE RESTRICT,
            annulled_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
          );
          CREATE UNIQUE INDEX IF NOT EXISTS uq_oc_document_annulments_entity ON oc_document_annulments (entity_type, entity_id);
        END IF;
      END $$;
    `);

    // Trigger de inmutabilidad (solo donde se crearon las tablas).
    await queryInterface.sequelize.query(`
      DO $outer$ BEGIN
        IF to_regclass('oc_clinical_records') IS NOT NULL THEN
          CREATE OR REPLACE FUNCTION oc_forbid_change() RETURNS trigger AS $fn$
          BEGIN
            IF TG_OP = 'DELETE' AND (
              current_setting('pitbox.allow_clinical_delete', true) = 'on'
              OR NOT EXISTS (SELECT 1 FROM "public"."tenants" t WHERE t.id = OLD.tenant_id)
            ) THEN
              RETURN OLD;
            END IF;
            RAISE EXCEPTION 'Los registros clínicos firmados no se pueden modificar ni borrar (%: %)', TG_TABLE_NAME, TG_OP
              USING ERRCODE = 'P0001';
          END;
          $fn$ LANGUAGE plpgsql;

          DROP TRIGGER IF EXISTS trg_oc_clinical_records_immutable ON oc_clinical_records;
          CREATE TRIGGER trg_oc_clinical_records_immutable BEFORE UPDATE OR DELETE ON oc_clinical_records
            FOR EACH ROW EXECUTE FUNCTION oc_forbid_change();
          DROP TRIGGER IF EXISTS trg_oc_prescriptions_immutable ON oc_prescriptions;
          CREATE TRIGGER trg_oc_prescriptions_immutable BEFORE UPDATE OR DELETE ON oc_prescriptions
            FOR EACH ROW EXECUTE FUNCTION oc_forbid_change();
          DROP TRIGGER IF EXISTS trg_oc_document_annulments_immutable ON oc_document_annulments;
          CREATE TRIGGER trg_oc_document_annulments_immutable BEFORE UPDATE OR DELETE ON oc_document_annulments
            FOR EACH ROW EXECUTE FUNCTION oc_forbid_change();
        END IF;
      END $outer$;
    `);
  },

  down: async (queryInterface) => {
    await queryInterface.sequelize.query(`
      SET LOCAL pitbox.allow_clinical_delete = 'on';
      DROP TABLE IF EXISTS oc_document_annulments;
      DROP TABLE IF EXISTS oc_exam_orders;
      DROP TABLE IF EXISTS oc_prescriptions;
      DROP TABLE IF EXISTS oc_clinical_records;
      DROP TABLE IF EXISTS oc_encounters;
      DROP TABLE IF EXISTS oc_professionals;
      DROP FUNCTION IF EXISTS oc_forbid_change();
    `);
  },
};
