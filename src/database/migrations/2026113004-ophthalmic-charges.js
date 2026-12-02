'use strict';

// Consultorio oftálmico, Fase 3 — cobro de la consulta. Ver services/ophthalmic/charges.service.js.
//
//   oc_tariffs  tarifa por tipo de cita: el producto de servicio (IVA
//               excluido) que se factura y, por eso, su precio y su cuenta de
//               ingreso. Una por tipo de cita en la empresa.
//   oc_charges  cobro de una cita: a quién se facturó (paciente o pagador),
//               la venta (factura electrónica) que lo respalda, la tarifa, y
//               el pago moderador que pagó el paciente (copago o cuota
//               moderadora: conceptoRecaudo del RIPS). Una cita se cobra una
//               sola vez (índice único sin contar los anulados).
//
// La factura, su asiento, la caja y la cartera los hace Ventas
// (controllers/sales/sales.controller.js create + confirm): aquí no se
// duplica nada de eso.
//
// Sin calificar con esquema: migrateAllTenantSchemas corre esto con el
// search_path de cada tenant. to_regclass porque también corre en `public`.

module.exports = {
  up: async (queryInterface) => {
    await queryInterface.sequelize.query(`
      DO $$ BEGIN
        IF to_regclass('oc_appointments') IS NOT NULL AND to_regclass('products') IS NOT NULL AND to_regclass('sales') IS NOT NULL THEN
          CREATE TABLE IF NOT EXISTS oc_tariffs (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            tenant_id UUID NOT NULL REFERENCES "public"."tenants"(id) ON DELETE CASCADE ON UPDATE CASCADE,
            appointment_type VARCHAR(30) NOT NULL,
            product_id UUID NOT NULL REFERENCES products(id) ON DELETE RESTRICT ON UPDATE CASCADE,
            created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
          );
          CREATE UNIQUE INDEX IF NOT EXISTS uq_oc_tariffs_type ON oc_tariffs (tenant_id, appointment_type);

          CREATE TABLE IF NOT EXISTS oc_charges (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            tenant_id UUID NOT NULL REFERENCES "public"."tenants"(id) ON DELETE CASCADE ON UPDATE CASCADE,
            branch_id UUID NOT NULL REFERENCES branches(id) ON DELETE RESTRICT ON UPDATE CASCADE,
            appointment_id UUID NOT NULL REFERENCES oc_appointments(id) ON DELETE RESTRICT ON UPDATE CASCADE,
            encounter_id UUID REFERENCES oc_encounters(id) ON DELETE SET NULL ON UPDATE CASCADE,
            patient_id UUID NOT NULL REFERENCES oc_patients(id) ON DELETE RESTRICT ON UPDATE CASCADE,
            billed_to VARCHAR(10) NOT NULL CHECK (billed_to IN ('patient', 'payer')),
            payer_type VARCHAR(30) NOT NULL,
            customer_id UUID NOT NULL REFERENCES customers(id) ON DELETE RESTRICT ON UPDATE CASCADE,
            product_id UUID NOT NULL REFERENCES products(id) ON DELETE RESTRICT ON UPDATE CASCADE,
            sale_id UUID REFERENCES sales(id) ON DELETE SET NULL ON UPDATE CASCADE,
            tariff_amount DECIMAL(15, 2) NOT NULL CHECK (tariff_amount >= 0),
            copay_concept VARCHAR(2) NOT NULL DEFAULT '05' CHECK (copay_concept IN ('01', '02', '03', '05')),
            copay_amount DECIMAL(15, 2) NOT NULL DEFAULT 0 CHECK (copay_amount >= 0),
            paid_amount DECIMAL(15, 2) NOT NULL DEFAULT 0,
            payment_method VARCHAR(30),
            status VARCHAR(12) NOT NULL DEFAULT 'pendiente' CHECK (status IN ('pendiente', 'facturado', 'fallido', 'anulado')),
            message VARCHAR(500),
            created_by UUID REFERENCES "public"."users"(id) ON DELETE SET NULL,
            created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
          );
          CREATE UNIQUE INDEX IF NOT EXISTS uq_oc_charges_appointment ON oc_charges (appointment_id) WHERE status <> 'anulado';
          CREATE INDEX IF NOT EXISTS idx_oc_charges_branch_date ON oc_charges (tenant_id, branch_id, created_at DESC);
          CREATE INDEX IF NOT EXISTS idx_oc_charges_sale ON oc_charges (sale_id);
        END IF;
      END $$;
    `);
  },

  down: async (queryInterface) => {
    await queryInterface.sequelize.query('DROP TABLE IF EXISTS oc_charges; DROP TABLE IF EXISTS oc_tariffs;');
  },
};
