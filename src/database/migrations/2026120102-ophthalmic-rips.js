'use strict';

// Consultorio oftálmico, Fase 6 — RIPS y pagadores (Resolución 948 de 2026).
//
//   oc_payer_contracts  contrato con un pagador (EPS, plan, aseguradora): CUCON,
//                       modalidad de pago, cobertura o plan de beneficios,
//                       póliza y vigencia. Va en la factura en salud.
//   oc_charges.*        contrato, autorización y justificación "sin contrato"
//                       de cada cobro (la factura en salud los lleva).
//   oc_rips_config      una fila por empresa: conexión al MUV (API FEV-RIPS
//                       de MinSalud) con el usuario de SISPRO del facturador.
//   oc_rips_documents   RIPS en JSON por factura (y por nota crédito, débito o
//                       de ajuste): validación local, envío al MUV, CUV,
//                       radicación ante el pagador (22 días hábiles).
//   oc_glosas           glosas del pagador sobre una factura radicada y su
//                       respuesta.
//
// Sin calificar con esquema (migrateAllTenantSchemas); to_regclass porque
// también corre en `public`.

module.exports = {
  up: async (queryInterface) => {
    await queryInterface.sequelize.query(`
      DO $$ BEGIN
        IF to_regclass('oc_charges') IS NOT NULL AND to_regclass('sales') IS NOT NULL THEN
          CREATE TABLE IF NOT EXISTS oc_payer_contracts (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            tenant_id UUID NOT NULL REFERENCES "public"."tenants"(id) ON DELETE CASCADE ON UPDATE CASCADE,
            customer_id UUID NOT NULL REFERENCES customers(id) ON UPDATE CASCADE,
            name VARCHAR(150) NOT NULL,
            cucon VARCHAR(60),
            contract_number VARCHAR(60),
            payment_modality VARCHAR(4) NOT NULL,
            coverage VARCHAR(4) NOT NULL,
            policy_number VARCHAR(60),
            valid_from DATE,
            valid_to DATE,
            credit_days INTEGER NOT NULL DEFAULT 30,
            is_active BOOLEAN NOT NULL DEFAULT TRUE,
            notes TEXT,
            created_by UUID,
            created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
          );
          CREATE INDEX IF NOT EXISTS oc_payer_contracts_customer_idx ON oc_payer_contracts (tenant_id, customer_id);

          ALTER TABLE oc_charges ADD COLUMN IF NOT EXISTS contract_id UUID REFERENCES oc_payer_contracts(id) ON UPDATE CASCADE;
          ALTER TABLE oc_charges ADD COLUMN IF NOT EXISTS authorization_number VARCHAR(30);
          ALTER TABLE oc_charges ADD COLUMN IF NOT EXISTS health_snapshot JSONB;

          CREATE TABLE IF NOT EXISTS oc_rips_config (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            tenant_id UUID NOT NULL UNIQUE REFERENCES "public"."tenants"(id) ON DELETE CASCADE ON UPDATE CASCADE,
            muv_base_url VARCHAR(255),
            sispro_document_type VARCHAR(4),
            sispro_document_number VARCHAR(20),
            sispro_password_enc TEXT,
            auto_send BOOLEAN NOT NULL DEFAULT FALSE,
            last_test_at TIMESTAMP WITH TIME ZONE,
            last_test_ok BOOLEAN,
            last_test_message VARCHAR(500),
            updated_by UUID,
            created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
          );

          CREATE TABLE IF NOT EXISTS oc_rips_documents (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            tenant_id UUID NOT NULL REFERENCES "public"."tenants"(id) ON DELETE CASCADE ON UPDATE CASCADE,
            branch_id UUID NOT NULL,
            sale_id UUID NOT NULL REFERENCES sales(id) ON UPDATE CASCADE,
            note_sale_id UUID REFERENCES sales(id) ON UPDATE CASCADE,
            kind VARCHAR(15) NOT NULL CHECK (kind IN ('factura', 'nota_credito', 'nota_debito', 'nota_ajuste')),
            revision INTEGER NOT NULL DEFAULT 1,
            invoice_number VARCHAR(40),
            note_number VARCHAR(40),
            payer_customer_id UUID,
            total DECIMAL(15, 2) NOT NULL DEFAULT 0,
            spec_version VARCHAR(120) NOT NULL,
            rips_json JSONB NOT NULL,
            local_errors JSONB NOT NULL DEFAULT '[]'::jsonb,
            status VARCHAR(15) NOT NULL DEFAULT 'generado' CHECK (status IN ('generado', 'con_errores', 'validado', 'enviado', 'aceptado', 'rechazado', 'reemplazado')),
            muv_response JSONB,
            muv_errors JSONB NOT NULL DEFAULT '[]'::jsonb,
            cuv VARCHAR(120),
            sent_at TIMESTAMP WITH TIME ZONE,
            accepted_at TIMESTAMP WITH TIME ZONE,
            filing_deadline TIMESTAMP WITH TIME ZONE,
            filed_at DATE,
            filing_reference VARCHAR(80),
            simulated BOOLEAN NOT NULL DEFAULT FALSE,
            created_by UUID,
            created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
          );
          CREATE INDEX IF NOT EXISTS oc_rips_documents_sale_idx ON oc_rips_documents (sale_id);
          CREATE INDEX IF NOT EXISTS oc_rips_documents_status_idx ON oc_rips_documents (tenant_id, status);

          CREATE TABLE IF NOT EXISTS oc_glosas (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            tenant_id UUID NOT NULL REFERENCES "public"."tenants"(id) ON DELETE CASCADE ON UPDATE CASCADE,
            sale_id UUID NOT NULL REFERENCES sales(id) ON UPDATE CASCADE,
            received_at DATE NOT NULL,
            reference VARCHAR(80),
            causal_code VARCHAR(10) NOT NULL,
            description TEXT NOT NULL,
            amount DECIMAL(15, 2) NOT NULL DEFAULT 0,
            status VARCHAR(15) NOT NULL DEFAULT 'recibida' CHECK (status IN ('recibida', 'respondida', 'aceptada', 'levantada', 'parcial')),
            response_deadline TIMESTAMP WITH TIME ZONE,
            response_code VARCHAR(10),
            response_text TEXT,
            responded_at DATE,
            accepted_amount DECIMAL(15, 2) NOT NULL DEFAULT 0,
            adjustment_rips_id UUID REFERENCES oc_rips_documents(id) ON UPDATE CASCADE,
            created_by UUID,
            created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
          );
          CREATE INDEX IF NOT EXISTS oc_glosas_sale_idx ON oc_glosas (sale_id);
        END IF;
      END $$;
    `);
  },
  down: async (queryInterface) => {
    await queryInterface.sequelize.query(`
      DROP TABLE IF EXISTS oc_glosas;
      DROP TABLE IF EXISTS oc_rips_documents;
      DROP TABLE IF EXISTS oc_rips_config;
      DO $$ BEGIN
        IF to_regclass('oc_charges') IS NOT NULL THEN
          ALTER TABLE oc_charges DROP COLUMN IF EXISTS contract_id;
          ALTER TABLE oc_charges DROP COLUMN IF EXISTS authorization_number;
          ALTER TABLE oc_charges DROP COLUMN IF EXISTS health_snapshot;
        END IF;
      END $$;
      DROP TABLE IF EXISTS oc_payer_contracts;
    `);
  },
};
