'use strict';

// Consultorio oftálmico, Fase 0 — configuración del consultorio por sede.
// Ver services/ophthalmic/clinicSettings.service.js y el diseño en
// "00 - Documentación/Módulo_Consultorio_Oftálmico_para_Pitbox_diseño_funcional_y_normativo.md".
//
//   oc_settings  una fila por sede (branch_id único). Datos del prestador de
//                servicios de salud: tipo (profesional independiente o IPS),
//                código de habilitación REPS (va en la factura en salud),
//                servicios habilitados, profesional responsable y banderas de
//                facturación en salud / RIPS. Sin fila = sede sin configurar.
//
// Los permisos del módulo no necesitan siembra: los valores por defecto salen
// del catálogo (config/permissions.catalog.js) y tenant_role_permissions solo
// guarda lo que cada empresa cambia.
//
// Sin calificar con esquema: migrateAllTenantSchemas corre esto con el
// search_path de cada tenant. to_regclass porque también corre en `public`.

module.exports = {
  up: async (queryInterface) => {
    await queryInterface.sequelize.query(`
      DO $$ BEGIN
        IF to_regclass('branches') IS NOT NULL THEN
          CREATE TABLE IF NOT EXISTS oc_settings (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            tenant_id UUID NOT NULL REFERENCES "public"."tenants"(id) ON DELETE CASCADE ON UPDATE CASCADE,
            branch_id UUID NOT NULL REFERENCES branches(id) ON DELETE CASCADE ON UPDATE CASCADE,
            provider_type VARCHAR(30) NOT NULL DEFAULT 'independent_professional'
              CHECK (provider_type IN ('independent_professional', 'ips')),
            provider_name VARCHAR(200),
            reps_code VARCHAR(20),
            habilitated_services JSONB NOT NULL DEFAULT '[]'::jsonb,
            habilitation_valid_until DATE,
            responsible_name VARCHAR(150),
            responsible_document VARCHAR(30),
            responsible_profession VARCHAR(20)
              CHECK (responsible_profession IS NULL OR responsible_profession IN ('optometrist', 'ophthalmologist')),
            responsible_registration VARCHAR(50),
            health_billing_enabled BOOLEAN NOT NULL DEFAULT false,
            rips_for_private_patients BOOLEAN NOT NULL DEFAULT false,
            dispenses_optical BOOLEAN NOT NULL DEFAULT true,
            fits_lenses_on_site BOOLEAN NOT NULL DEFAULT false,
            notes TEXT,
            updated_by UUID REFERENCES "public"."users"(id) ON DELETE SET NULL,
            created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
          );
          CREATE UNIQUE INDEX IF NOT EXISTS uq_oc_settings_branch ON oc_settings (branch_id);
          CREATE INDEX IF NOT EXISTS idx_oc_settings_tenant ON oc_settings (tenant_id);
        END IF;
      END $$;
    `);
  },

  down: async (queryInterface) => {
    await queryInterface.sequelize.query('DROP TABLE IF EXISTS oc_settings');
  },
};
