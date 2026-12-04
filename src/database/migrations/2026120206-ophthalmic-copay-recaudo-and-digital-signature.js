'use strict';

// Consultorio oftálmico — decisiones del 3 de diciembre de 2026:
//
// 1. Pago moderador como lo establece la Res. 948 de 2026 (DT2 §9, "Facturación
//    de pagos moderadores"): el copago o la cuota moderadora se factura aparte
//    al paciente con tipo de operación SS-Recaudo, como recurso recibido a
//    favor del tercero (la EPS), NO como ingreso del prestador. Va a
//    281505 Valores recibidos para terceros (mapeo health_copay_third_party) y
//    se acredita a la factura en salud de la EPS (PrepaidPayment).
//      oc_charges.copay_sale_id  factura SS-Recaudo del paciente.
//
// 2. Firma digital de la historia clínica y de la fórmula con el certificado
//    de facturación electrónica de la empresa (PKCS#7/CMS separado sobre el
//    contenido canónico de la versión).
//      oc_clinical_records.digital_signature / signature_certificate
//      oc_prescriptions.digital_signature / signature_certificate
//    (ADD COLUMN no dispara el trigger de inmutabilidad: solo UPDATE/DELETE
//    de filas.)
//
// Sin calificar con esquema (migrateAllTenantSchemas).

const NEW_ACCOUNTS = [
  { code: '2815', name: 'Ingresos Recibidos para Terceros', type: 'pasivo', parent: '28', accepts: false, event: null },
  { code: '281505', name: 'Valores Recibidos para Terceros', type: 'pasivo', parent: '2815', accepts: true, event: 'health_copay_third_party' },
];

module.exports = {
  up: async (queryInterface, Sequelize, context) => {
    const q = (sql, replacements) => queryInterface.sequelize.query(sql, { replacements });

    await q(`
      DO $$ BEGIN
        IF to_regclass('oc_charges') IS NOT NULL THEN
          ALTER TABLE oc_charges ADD COLUMN IF NOT EXISTS copay_sale_id UUID;
          CREATE INDEX IF NOT EXISTS oc_charges_copay_sale_idx ON oc_charges (copay_sale_id) WHERE copay_sale_id IS NOT NULL;
        END IF;
        IF to_regclass('oc_clinical_records') IS NOT NULL THEN
          ALTER TABLE oc_clinical_records ADD COLUMN IF NOT EXISTS digital_signature TEXT;
          ALTER TABLE oc_clinical_records ADD COLUMN IF NOT EXISTS signature_certificate JSONB;
        END IF;
        IF to_regclass('oc_prescriptions') IS NOT NULL THEN
          ALTER TABLE oc_prescriptions ADD COLUMN IF NOT EXISTS digital_signature TEXT;
          ALTER TABLE oc_prescriptions ADD COLUMN IF NOT EXISTS signature_certificate JSONB;
        END IF;
      END $$;
    `);

    // Cuenta 281505 y su mapeo, solo en empresas con plan de cuentas.
    const [[hasCoa]] = await q(`SELECT to_regclass('chart_of_accounts') IS NOT NULL AND to_regclass('account_mappings') IS NOT NULL AS ok`);
    if (!hasCoa?.ok) return;
    const [tenants] = context?.tenantId
      ? await q('SELECT DISTINCT tenant_id FROM chart_of_accounts WHERE tenant_id = :tenantId', { tenantId: context.tenantId })
      : await q('SELECT DISTINCT tenant_id FROM chart_of_accounts');

    for (const { tenant_id } of tenants) {
      for (const acc of NEW_ACCOUNTS) {
        let [[account]] = await q('SELECT id FROM chart_of_accounts WHERE tenant_id = :tenantId AND code = :code LIMIT 1', { tenantId: tenant_id, code: acc.code });
        if (!account) {
          const [[parent]] = await q('SELECT id, level FROM chart_of_accounts WHERE tenant_id = :tenantId AND code = :code LIMIT 1', { tenantId: tenant_id, code: acc.parent });
          if (!parent) break; // plan de cuentas atípico: no forzar
          [[account]] = await q(
            `INSERT INTO chart_of_accounts
               (id, tenant_id, code, name, account_type, parent_id, level, accepts_entries, is_active, created_at, updated_at)
             VALUES (gen_random_uuid(), :tenantId, :code, :name, :type, :parentId, :level, :accepts, true, NOW(), NOW())
             RETURNING id`,
            { tenantId: tenant_id, code: acc.code, name: acc.name, type: acc.type, parentId: parent.id, level: (Number(parent.level) || 2) + 1, accepts: acc.accepts },
          );
        }
        if (acc.event) {
          await q(
            `INSERT INTO account_mappings (id, tenant_id, event_type, account_id, created_at, updated_at)
             VALUES (gen_random_uuid(), :tenantId, :event, :accountId, NOW(), NOW())
             ON CONFLICT (tenant_id, event_type) DO NOTHING`,
            { tenantId: tenant_id, event: acc.event, accountId: account.id },
          );
        }
      }
    }
  },

  down: async (queryInterface) => {
    const q = (sql) => queryInterface.sequelize.query(sql);
    await q(`
      DO $$ BEGIN
        IF to_regclass('account_mappings') IS NOT NULL THEN
          DELETE FROM account_mappings WHERE event_type = 'health_copay_third_party';
        END IF;
      END $$;
      ALTER TABLE IF EXISTS oc_charges DROP COLUMN IF EXISTS copay_sale_id;
      ALTER TABLE IF EXISTS oc_clinical_records DROP COLUMN IF EXISTS digital_signature, DROP COLUMN IF EXISTS signature_certificate;
      ALTER TABLE IF EXISTS oc_prescriptions DROP COLUMN IF EXISTS digital_signature, DROP COLUMN IF EXISTS signature_certificate;
    `);
  },
};
