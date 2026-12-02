'use strict';

// Consultorio oftálmico y óptica, Fase 5 — seguimiento y posventa.
//
//   oo_orders.share_token     enlace público de seguimiento del pedido (solo
//                             estado y fechas, nunca datos clínicos).
//   oo_orders.ready_*         aviso "tus gafas están listas" por WhatsApp.
//   oo_settings               aviso automático y meses de garantía.
//   oc_settings.rx_reminder_* recordatorio de control cuando se acerca el
//                             vencimiento de la fórmula (por sede).
//   oc_rx_reminders           cada recordatorio de control enviado (WhatsApp,
//                             enlace wa.me o tarea en CRM). La fórmula es
//                             inmutable (trigger), por eso va en tabla aparte.
//   oo_incidents              garantías, quejas, devoluciones, ajustes e
//                             incidentes adversos (tecnovigilancia), con
//                             bitácora de acciones y estado de notificación.
//
// Sin calificar con esquema (migrateAllTenantSchemas); to_regclass porque
// también corre en `public`.

module.exports = {
  up: async (queryInterface) => {
    await queryInterface.sequelize.query(`
      DO $$ BEGIN
        IF to_regclass('oo_orders') IS NOT NULL THEN
          ALTER TABLE oo_orders ADD COLUMN IF NOT EXISTS share_token UUID NOT NULL DEFAULT gen_random_uuid();
          ALTER TABLE oo_orders ADD COLUMN IF NOT EXISTS ready_notified_at TIMESTAMP WITH TIME ZONE;
          ALTER TABLE oo_orders ADD COLUMN IF NOT EXISTS ready_notify_error VARCHAR(255);
          CREATE UNIQUE INDEX IF NOT EXISTS oo_orders_share_token_uq ON oo_orders (share_token);

          ALTER TABLE oo_settings ADD COLUMN IF NOT EXISTS notify_ready_whatsapp BOOLEAN NOT NULL DEFAULT TRUE;
          ALTER TABLE oo_settings ADD COLUMN IF NOT EXISTS warranty_months INTEGER NOT NULL DEFAULT 6;

          CREATE TABLE IF NOT EXISTS oo_incidents (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            tenant_id UUID NOT NULL REFERENCES "public"."tenants"(id) ON DELETE CASCADE ON UPDATE CASCADE,
            branch_id UUID NOT NULL REFERENCES branches(id) ON UPDATE CASCADE,
            number VARCHAR(20) NOT NULL,
            kind VARCHAR(20) NOT NULL CHECK (kind IN ('garantia', 'queja', 'devolucion', 'ajuste', 'incidente_adverso')),
            status VARCHAR(15) NOT NULL DEFAULT 'abierto' CHECK (status IN ('abierto', 'en_gestion', 'resuelto', 'cerrado')),
            patient_id UUID REFERENCES oc_patients(id) ON UPDATE CASCADE,
            order_id UUID REFERENCES oo_orders(id) ON UPDATE CASCADE,
            lab_supplier_id UUID REFERENCES suppliers(id) ON DELETE SET NULL ON UPDATE CASCADE,
            product_id UUID REFERENCES products(id) ON DELETE SET NULL ON UPDATE CASCADE,
            device_description VARCHAR(255),
            description TEXT NOT NULL,
            occurred_at DATE NOT NULL,
            detected_at DATE NOT NULL,
            warranty_until DATE,
            warranty_applies BOOLEAN,
            severity VARCHAR(10) CHECK (severity IS NULL OR severity IN ('serio', 'no_serio')),
            invima_reportable BOOLEAN NOT NULL DEFAULT FALSE,
            invima_deadline DATE,
            invima_reported_at DATE,
            invima_report_reference VARCHAR(80),
            lab_notified_at DATE,
            resolution_kind VARCHAR(25) CHECK (resolution_kind IS NULL OR resolution_kind IN ('reproceso_lab', 'cambio', 'ajuste', 'reembolso', 'sin_lugar', 'otro')),
            resolution TEXT,
            responsible_user_id UUID,
            actions JSONB NOT NULL DEFAULT '[]'::jsonb,
            closed_at TIMESTAMP WITH TIME ZONE,
            created_by UUID,
            created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
            UNIQUE (tenant_id, number)
          );
          CREATE INDEX IF NOT EXISTS oo_incidents_status_idx ON oo_incidents (tenant_id, status);
          CREATE INDEX IF NOT EXISTS oo_incidents_order_idx ON oo_incidents (order_id);
          CREATE INDEX IF NOT EXISTS oo_incidents_patient_idx ON oo_incidents (patient_id);
        END IF;

        IF to_regclass('oc_prescriptions') IS NOT NULL THEN
          ALTER TABLE oc_settings ADD COLUMN IF NOT EXISTS rx_reminders_auto BOOLEAN NOT NULL DEFAULT FALSE;
          ALTER TABLE oc_settings ADD COLUMN IF NOT EXISTS rx_reminder_days INTEGER NOT NULL DEFAULT 30;

          CREATE TABLE IF NOT EXISTS oc_rx_reminders (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            tenant_id UUID NOT NULL REFERENCES "public"."tenants"(id) ON DELETE CASCADE ON UPDATE CASCADE,
            prescription_id UUID NOT NULL REFERENCES oc_prescriptions(id) ON UPDATE CASCADE,
            patient_id UUID NOT NULL REFERENCES oc_patients(id) ON UPDATE CASCADE,
            channel VARCHAR(15) NOT NULL CHECK (channel IN ('whatsapp', 'wa_link', 'crm_task')),
            status VARCHAR(10) NOT NULL CHECK (status IN ('enviado', 'error')),
            error VARCHAR(255),
            follow_up_task_id UUID,
            automatic BOOLEAN NOT NULL DEFAULT FALSE,
            created_by UUID,
            created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
          );
          CREATE INDEX IF NOT EXISTS oc_rx_reminders_rx_idx ON oc_rx_reminders (prescription_id);
        END IF;
      END $$;
    `);
  },
  down: async (queryInterface) => {
    await queryInterface.sequelize.query(`
      DROP TABLE IF EXISTS oc_rx_reminders;
      DROP TABLE IF EXISTS oo_incidents;
      DO $$ BEGIN
        IF to_regclass('oo_orders') IS NOT NULL THEN
          DROP INDEX IF EXISTS oo_orders_share_token_uq;
          ALTER TABLE oo_orders DROP COLUMN IF EXISTS share_token;
          ALTER TABLE oo_orders DROP COLUMN IF EXISTS ready_notified_at;
          ALTER TABLE oo_orders DROP COLUMN IF EXISTS ready_notify_error;
          ALTER TABLE oo_settings DROP COLUMN IF EXISTS notify_ready_whatsapp;
          ALTER TABLE oo_settings DROP COLUMN IF EXISTS warranty_months;
        END IF;
        IF to_regclass('oc_settings') IS NOT NULL THEN
          ALTER TABLE oc_settings DROP COLUMN IF EXISTS rx_reminders_auto;
          ALTER TABLE oc_settings DROP COLUMN IF EXISTS rx_reminder_days;
        END IF;
      END $$;
    `);
  },
};
