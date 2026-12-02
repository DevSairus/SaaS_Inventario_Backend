'use strict';

// Óptica del consultorio, Fase 4 — catálogo, pedido de gafas, laboratorio,
// control de calidad y entrega. Ver services/ophthalmic/opticalOrders.service.js.
//
//   oo_settings          una fila por empresa: el producto "lentes formulados"
//                        que se compra al laboratorio y se vende (IVA excluido).
//   oo_lab_profiles      perfil de laboratorio sobre un proveedor: certificado
//                        de capacidad de producción (INVIMA), vencimiento y
//                        tiempo típico de entrega (Decreto 1030 de 2007).
//   oo_product_profiles  ficha óptica de un producto del inventario: tipo
//                        (montura, lente de stock, lente de contacto, solución,
//                        accesorio) y atributos de la montura (marca,
//                        referencia, color, calibre, puente, varilla, material).
//   oo_orders            pedido de gafas (OO-000001) desde la fórmula:
//                        cotizado → aprobado (abono) → pedido_lab (orden de
//                        compra) → recibido → calidad_ok → entregado (factura),
//                        o cancelado. Un rechazo de calidad lo devuelve a
//                        pedido_lab (reproceso).
//   oo_qc_inspections    medición en lensómetro contra la fórmula, con las
//                        desviaciones y el resultado.
//   oo_deliveries        acta de entrega: quién recibe, profesional que
//                        supervisa, instrucciones y confrontación de lo
//                        prescrito contra lo dispensado.
//
// Sin calificar con esquema: migrateAllTenantSchemas corre esto con el
// search_path de cada tenant. to_regclass porque también corre en `public`.

module.exports = {
  up: async (queryInterface) => {
    await queryInterface.sequelize.query(`
      DO $$ BEGIN
        IF to_regclass('oc_prescriptions') IS NOT NULL AND to_regclass('suppliers') IS NOT NULL AND to_regclass('purchases') IS NOT NULL THEN
          CREATE TABLE IF NOT EXISTS oo_settings (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            tenant_id UUID NOT NULL REFERENCES "public"."tenants"(id) ON DELETE CASCADE ON UPDATE CASCADE,
            lens_product_id UUID REFERENCES products(id) ON DELETE SET NULL ON UPDATE CASCADE,
            min_deposit_percent INTEGER NOT NULL DEFAULT 50 CHECK (min_deposit_percent BETWEEN 0 AND 100),
            created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
          );
          CREATE UNIQUE INDEX IF NOT EXISTS uq_oo_settings_tenant ON oo_settings (tenant_id);

          CREATE TABLE IF NOT EXISTS oo_lab_profiles (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            tenant_id UUID NOT NULL REFERENCES "public"."tenants"(id) ON DELETE CASCADE ON UPDATE CASCADE,
            supplier_id UUID NOT NULL REFERENCES suppliers(id) ON DELETE CASCADE ON UPDATE CASCADE,
            certificate_number VARCHAR(60),
            certificate_issued_at DATE,
            certificate_expires_at DATE,
            typical_days INTEGER CHECK (typical_days IS NULL OR typical_days BETWEEN 0 AND 120),
            is_active BOOLEAN NOT NULL DEFAULT true,
            notes TEXT,
            created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
          );
          CREATE UNIQUE INDEX IF NOT EXISTS uq_oo_lab_profiles_supplier ON oo_lab_profiles (supplier_id);

          CREATE TABLE IF NOT EXISTS oo_product_profiles (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            tenant_id UUID NOT NULL REFERENCES "public"."tenants"(id) ON DELETE CASCADE ON UPDATE CASCADE,
            product_id UUID NOT NULL REFERENCES products(id) ON DELETE CASCADE ON UPDATE CASCADE,
            kind VARCHAR(20) NOT NULL CHECK (kind IN ('montura', 'lente_stock', 'lente_contacto', 'solucion', 'accesorio')),
            brand VARCHAR(80),
            reference VARCHAR(80),
            color VARCHAR(60),
            size VARCHAR(20),
            bridge VARCHAR(20),
            temple VARCHAR(20),
            material VARCHAR(60),
            notes TEXT,
            created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
          );
          CREATE UNIQUE INDEX IF NOT EXISTS uq_oo_product_profiles_product ON oo_product_profiles (product_id);
          CREATE INDEX IF NOT EXISTS idx_oo_product_profiles_kind ON oo_product_profiles (tenant_id, kind);

          CREATE TABLE IF NOT EXISTS oo_orders (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            tenant_id UUID NOT NULL REFERENCES "public"."tenants"(id) ON DELETE CASCADE ON UPDATE CASCADE,
            branch_id UUID NOT NULL REFERENCES branches(id) ON DELETE RESTRICT ON UPDATE CASCADE,
            number VARCHAR(20) NOT NULL,
            patient_id UUID NOT NULL REFERENCES oc_patients(id) ON DELETE RESTRICT ON UPDATE CASCADE,
            customer_id UUID REFERENCES customers(id) ON DELETE RESTRICT ON UPDATE CASCADE,
            prescription_id UUID REFERENCES oc_prescriptions(id) ON DELETE RESTRICT,
            kind VARCHAR(20) NOT NULL CHECK (kind IN ('gafa_completa', 'solo_lentes', 'solo_montura')),
            status VARCHAR(15) NOT NULL DEFAULT 'cotizado'
              CHECK (status IN ('cotizado', 'aprobado', 'pedido_lab', 'recibido', 'calidad_ok', 'entregado', 'cancelado')),
            frame_source VARCHAR(10) CHECK (frame_source IS NULL OR frame_source IN ('stock', 'paciente')),
            frame_product_id UUID REFERENCES products(id) ON DELETE RESTRICT ON UPDATE CASCADE,
            frame_description VARCHAR(200),
            frame_price DECIMAL(15, 2) NOT NULL DEFAULT 0,
            lens_spec JSONB NOT NULL DEFAULT '{}'::jsonb,
            measurements JSONB NOT NULL DEFAULT '{}'::jsonb,
            lab_supplier_id UUID REFERENCES suppliers(id) ON DELETE RESTRICT ON UPDATE CASCADE,
            lens_cost DECIMAL(15, 2) NOT NULL DEFAULT 0,
            lens_price DECIMAL(15, 2) NOT NULL DEFAULT 0,
            extra_items JSONB NOT NULL DEFAULT '[]'::jsonb,
            total DECIMAL(15, 2) NOT NULL DEFAULT 0,
            deposit_total DECIMAL(15, 2) NOT NULL DEFAULT 0,
            advance_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
            purchase_id UUID REFERENCES purchases(id) ON DELETE SET NULL ON UPDATE CASCADE,
            lab_reference VARCHAR(60),
            promised_date DATE,
            approved_at TIMESTAMP WITH TIME ZONE,
            approved_by UUID REFERENCES "public"."users"(id) ON DELETE SET NULL,
            lab_ordered_at TIMESTAMP WITH TIME ZONE,
            received_at TIMESTAMP WITH TIME ZONE,
            qc_passed_at TIMESTAMP WITH TIME ZONE,
            delivered_at TIMESTAMP WITH TIME ZONE,
            sale_id UUID REFERENCES sales(id) ON DELETE SET NULL ON UPDATE CASCADE,
            reprocess_count INTEGER NOT NULL DEFAULT 0,
            cancelled_reason VARCHAR(500),
            notes TEXT,
            created_by UUID REFERENCES "public"."users"(id) ON DELETE SET NULL,
            created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
          );
          CREATE UNIQUE INDEX IF NOT EXISTS uq_oo_orders_number ON oo_orders (tenant_id, number);
          CREATE INDEX IF NOT EXISTS idx_oo_orders_status ON oo_orders (tenant_id, branch_id, status, created_at DESC);
          CREATE INDEX IF NOT EXISTS idx_oo_orders_patient ON oo_orders (patient_id);

          CREATE TABLE IF NOT EXISTS oo_qc_inspections (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            tenant_id UUID NOT NULL REFERENCES "public"."tenants"(id) ON DELETE CASCADE ON UPDATE CASCADE,
            order_id UUID NOT NULL REFERENCES oo_orders(id) ON DELETE CASCADE,
            measured JSONB NOT NULL,
            deviations JSONB NOT NULL,
            tolerances_version VARCHAR(60) NOT NULL,
            result VARCHAR(10) NOT NULL CHECK (result IN ('aprobado', 'rechazado')),
            notes TEXT,
            inspected_by UUID REFERENCES "public"."users"(id) ON DELETE SET NULL,
            created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
          );
          CREATE INDEX IF NOT EXISTS idx_oo_qc_order ON oo_qc_inspections (order_id, created_at);

          CREATE TABLE IF NOT EXISTS oo_deliveries (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            tenant_id UUID NOT NULL REFERENCES "public"."tenants"(id) ON DELETE CASCADE ON UPDATE CASCADE,
            order_id UUID NOT NULL REFERENCES oo_orders(id) ON DELETE CASCADE,
            supervisor_id UUID NOT NULL REFERENCES "public"."users"(id) ON DELETE RESTRICT,
            supervisor_snapshot JSONB NOT NULL,
            receiver_name VARCHAR(150) NOT NULL,
            receiver_document VARCHAR(30),
            receiver_relationship VARCHAR(50),
            instructions TEXT NOT NULL,
            confrontation JSONB NOT NULL,
            sale_id UUID REFERENCES sales(id) ON DELETE SET NULL ON UPDATE CASCADE,
            delivered_by UUID REFERENCES "public"."users"(id) ON DELETE SET NULL,
            delivered_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
          );
          CREATE UNIQUE INDEX IF NOT EXISTS uq_oo_deliveries_order ON oo_deliveries (order_id);
        END IF;
      END $$;
    `);
  },

  down: async (queryInterface) => {
    await queryInterface.sequelize.query(`
      DROP TABLE IF EXISTS oo_deliveries;
      DROP TABLE IF EXISTS oo_qc_inspections;
      DROP TABLE IF EXISTS oo_orders;
      DROP TABLE IF EXISTS oo_product_profiles;
      DROP TABLE IF EXISTS oo_lab_profiles;
      DROP TABLE IF EXISTS oo_settings;
    `);
  },
};
