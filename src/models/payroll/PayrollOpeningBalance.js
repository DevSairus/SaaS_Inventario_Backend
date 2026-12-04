// backend/src/models/payroll/PayrollOpeningBalance.js
// Saldo inicial de nómina por empleado y año (migración 2026120207). Ver
// services/payroll/payrollOpeningBalance.service.js.
const { DataTypes } = require('sequelize');
const { sequelize } = require('../../config/database');

// Función: Sequelize modifica el objeto de cada atributo; no se puede compartir.
const money = () => ({ type: DataTypes.DECIMAL(15, 2), allowNull: false, defaultValue: 0 });

const PayrollOpeningBalance = sequelize.define('PayrollOpeningBalance', {
  id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
  tenant_id: { type: DataTypes.UUID, allowNull: false },
  employee_id: { type: DataTypes.UUID, allowNull: false },
  year: { type: DataTypes.INTEGER, allowNull: false },
  cutoff_date: { type: DataTypes.DATEONLY, allowNull: false },
  base_prestacional: money(),
  dias_trabajados: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
  cesantias: money(),
  intereses_cesantias: money(),
  prima_pagada_semestre: money(),
  ingresos_gravados: money(),
  auxilio_transporte: money(),
  cesantias_pagadas: money(),
  aportes_salud: money(),
  aportes_pension: money(),
  pension_voluntaria: money(),
  aportes_afc: money(),
  retencion_fuente: money(),
  journal_entry_id: { type: DataTypes.UUID, allowNull: true },
  notes: { type: DataTypes.TEXT, allowNull: true },
  created_by: { type: DataTypes.UUID, allowNull: true },
}, { tableName: 'payroll_opening_balances', timestamps: true, underscored: true, createdAt: 'created_at', updatedAt: 'updated_at' });

module.exports = PayrollOpeningBalance;
