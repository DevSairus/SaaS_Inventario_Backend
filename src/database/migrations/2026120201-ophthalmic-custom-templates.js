'use strict';

// Consultorio oftálmico — plantillas de historia clínica personalizadas por
// empresa (oc_clinical_templates).
//
// Cada fila es UNA versión de una plantilla de la empresa (clave c_…). No se
// edita: guardar cambios inserta la versión siguiente, porque cada registro
// firmado guarda clave + versión y debe poder mostrarse igual años después.
// Solo is_active cambia (activar o retirar la plantilla para atenciones
// nuevas). replaces_base = la plantilla reemplaza a la de fábrica base_key
// (optometría, oftalmología, control) en las atenciones nuevas.
//
// Sin calificar con esquema (migrateAllTenantSchemas); to_regclass porque
// también corre en `public`.

module.exports = {
  up: async (queryInterface) => {
    await queryInterface.sequelize.query(`
      DO $$ BEGIN
        IF to_regclass('oc_encounters') IS NOT NULL THEN
          CREATE TABLE IF NOT EXISTS oc_clinical_templates (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            tenant_id UUID NOT NULL REFERENCES "public"."tenants"(id) ON DELETE CASCADE ON UPDATE CASCADE,
            key VARCHAR(40) NOT NULL,
            version INTEGER NOT NULL,
            base_key VARCHAR(40),
            replaces_base BOOLEAN NOT NULL DEFAULT FALSE,
            name VARCHAR(120) NOT NULL,
            sections JSONB NOT NULL,
            is_active BOOLEAN NOT NULL DEFAULT TRUE,
            created_by UUID,
            created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
            CONSTRAINT oc_clinical_templates_key_chk CHECK (key LIKE 'c\\_%'),
            CONSTRAINT oc_clinical_templates_version_uq UNIQUE (tenant_id, key, version)
          );
        END IF;
      END $$;
    `);
  },

  down: async (queryInterface) => {
    await queryInterface.sequelize.query('DROP TABLE IF EXISTS oc_clinical_templates;');
  },
};
