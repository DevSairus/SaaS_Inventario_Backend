'use strict';

// Rol 'accounting_assistant' (Auxiliar contable): registra y prepara la
// contabilidad (hereda los accesos del contador, ver middleware/auth.js
// ROLE_INHERITS), pero no contabiliza, anula ni reversa asientos, no cierra ni
// reabre períodos, no ejecuta migraciones de cuentas ni cambia el plan de
// cuentas o los mapeos contables (denyRoles en las rutas).
//
// users vive en public: solo se amplía su CHECK de roles.

const ROLES = ['super_admin', 'admin', 'manager', 'seller', 'warehouse_keeper', 'inventory_lead', 'accountant', 'accounting_assistant', 'user', 'viewer', 'technician', 'support'];

module.exports = {
  up: async (queryInterface) => {
    const [[exists]] = await queryInterface.sequelize.query(`SELECT to_regclass('"public"."users"') IS NOT NULL AS ok`);
    if (!exists?.ok) return;
    await queryInterface.sequelize.query(`ALTER TABLE "public"."users" DROP CONSTRAINT IF EXISTS users_role_check`);
    await queryInterface.sequelize.query(`ALTER TABLE "public"."users" ADD CONSTRAINT users_role_check CHECK (role IN (${ROLES.map((r) => `'${r}'`).join(', ')}))`);
  },

  down: async (queryInterface) => {
    const prev = ROLES.filter((r) => r !== 'accounting_assistant');
    await queryInterface.sequelize.query(`UPDATE "public"."users" SET role = 'accountant' WHERE role = 'accounting_assistant'`);
    await queryInterface.sequelize.query(`ALTER TABLE "public"."users" DROP CONSTRAINT IF EXISTS users_role_check`);
    await queryInterface.sequelize.query(`ALTER TABLE "public"."users" ADD CONSTRAINT users_role_check CHECK (role IN (${prev.map((r) => `'${r}'`).join(', ')}))`);
  },
};
