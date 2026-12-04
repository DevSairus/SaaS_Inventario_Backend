// backend/src/models/accounting/Loan.js
//
// Crédito (bancario o con tercero) — Fase 2 del plan de Contabilidad
// Pitbox. Ver Contabilidad-Plan-Ejecucion-Fases-1-4.md §Fase 2.
//
// `liability_account_id` / `interest_expense_account_id` se eligen por
// crédito (no vía AccountMapping global) -- mismo criterio que
// asset_account_id/accumulated_depreciation_account_id en FixedAsset.js:
// el pasivo financiero puede necesitar una subcuenta por entidad
// financiera, y no siempre todos los créditos de un tenant caen en la
// misma cuenta.
const { DataTypes } = require('sequelize');
const { sequelize } = require('../../config/database');

const Loan = sequelize.define(
  'Loan',
  {
    id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
    tenant_id: { type: DataTypes.UUID, allowNull: false },
    branch_id: { type: DataTypes.UUID, allowNull: true },

    lender_name: { type: DataTypes.STRING(150), allowNull: false },
    loan_type: {
      type: DataTypes.STRING(20),
      allowNull: false,
      validate: { isIn: [['bancario', 'tercero']] },
    },

    principal_amount: { type: DataTypes.DECIMAL(15, 2), allowNull: false },
    annual_interest_rate: { type: DataTypes.DECIMAL(7, 4), allowNull: false },
    term_months: { type: DataTypes.INTEGER, allowNull: false },

    // frances = cuota fija; aleman = abono constante a capital; americano =
    // solo intereses y el capital al final (migración 2026120403).
    amortization_system: {
      type: DataTypes.STRING(20),
      allowNull: false,
      defaultValue: 'frances',
      validate: { isIn: [['frances', 'aleman', 'americano']] },
    },
    // Meses entre cuotas: 1, 2, 3, 6 o 12. term_months es múltiplo.
    payment_frequency_months: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 1, validate: { isIn: [[1, 2, 3, 6, 12]] } },
    // nominal = tasa anual nominal; efectiva = efectiva anual (E.A.).
    rate_type: { type: DataTypes.STRING(10), allowNull: false, defaultValue: 'nominal', validate: { isIn: [['nominal', 'efectiva']] } },
    // Cuotas de gracia al inicio: interest_only = solo intereses; total = no
    // se paga y el interés se capitaliza.
    grace_periods: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    grace_type: { type: DataTypes.STRING(20), allowNull: false, defaultValue: 'interest_only', validate: { isIn: [['interest_only', 'total']] } },

    disbursement_date: { type: DataTypes.DATEONLY, allowNull: false },
    first_payment_date: { type: DataTypes.DATEONLY, allowNull: false },

    liability_account_id: { type: DataTypes.UUID, allowNull: false },
    interest_expense_account_id: { type: DataTypes.UUID, allowNull: false },

    status: {
      type: DataTypes.STRING(20),
      allowNull: false,
      defaultValue: 'activo',
      validate: { isIn: [['activo', 'pagado', 'cancelado']] },
    },

    created_by: { type: DataTypes.UUID, allowNull: true },
  },
  {
    tableName: 'loans',
    timestamps: true,
    underscored: true,
    indexes: [
      { fields: ['tenant_id'] },
      { fields: ['tenant_id', 'status'] },
    ],
  }
);

module.exports = Loan;
