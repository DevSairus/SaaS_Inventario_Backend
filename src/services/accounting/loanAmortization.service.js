// backend/src/services/accounting/loanAmortization.service.js
//
// Cálculo de la tabla de amortización de un Loan (sistema francés: cuota
// fija, proporción capital/interés variable). Ver
// Contabilidad-Plan-Ejecucion-Fases-1-4.md — Fase 2.
//
// Fórmula cerrada (no requiere iteración día a día): la tabla completa se
// calcula y se guarda de una sola vez al crear el crédito.
//
// Fechas en UTC a propósito, mismo criterio que
// fixedAssetDepreciation.service.js: `disbursement_date`/`first_payment_date`
// son DATEONLY ('YYYY-MM-DD') y Node los parsea como medianoche UTC sin
// importar la zona horaria del proceso -- usar getters *locales* en un
// proceso corriendo en America/Bogota (UTC-5) puede leer el día anterior.
function pad2(n) { return String(n).padStart(2, '0'); }

function round2(n) { return Math.round(n * 100) / 100; }

/**
 * Suma `months` meses a una fecha, en UTC, con el día clampeado al último
 * día del mes destino si el mes destino tiene menos días (ej. 31 de enero +
 * 1 mes -> 28/29 de febrero, no "3 de marzo" como haría un Date normal sin
 * clamping).
 */
function addMonthsClamped(date, months) {
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth(); // 0-indexado
  const day = date.getUTCDate();

  const targetIndex = month + months;
  const targetYear = year + Math.floor(targetIndex / 12);
  const targetMonth = ((targetIndex % 12) + 12) % 12;
  const daysInTargetMonth = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
  const targetDay = Math.min(day, daysInTargetMonth);

  return new Date(Date.UTC(targetYear, targetMonth, targetDay));
}

function toDateOnlyString(date) {
  return `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}`;
}

const SYSTEMS = ['frances', 'aleman', 'americano'];
const FREQUENCIES = [1, 2, 3, 6, 12];

/**
 * Tasa del período a partir de la tasa anual (en %):
 *  - nominal: anual / períodos del año (12 / frecuencia);
 *  - efectiva (E.A.): (1 + EA)^(frecuencia/12) − 1.
 */
function periodRate(annualRatePct, frequencyMonths = 1, rateType = 'nominal') {
  const annual = Number(annualRatePct) / 100;
  const f = Number(frequencyMonths) || 1;
  if (!annual) return 0;
  if (rateType === 'efectiva') return Math.pow(1 + annual, f / 12) - 1;
  return annual * f / 12;
}

/**
 * Valida los parámetros del crédito y devuelve el número de cuotas.
 * Lanza Error con statusCode 400 si algo no cuadra.
 */
function validateLoanTerms(loan) {
  const bad = (m) => { const e = new Error(m); e.statusCode = 400; return e; };
  const system = loan.amortization_system || 'frances';
  const f = Number(loan.payment_frequency_months || 1);
  const term = Number(loan.term_months);
  const grace = Number(loan.grace_periods || 0);
  if (!SYSTEMS.includes(system)) throw bad('Sistema de amortización inválido');
  if (!FREQUENCIES.includes(f)) throw bad('Periodicidad inválida (1, 2, 3, 6 o 12 meses)');
  if (!Number.isInteger(term) || term <= 0) throw bad('El plazo (en meses) debe ser mayor a 0');
  if (term % f !== 0) throw bad(`El plazo (${term} meses) debe ser múltiplo de la periodicidad (${f} meses)`);
  const n = term / f;
  if (!Number.isInteger(grace) || grace < 0) throw bad('Las cuotas de gracia no pueden ser negativas');
  if (grace >= n) throw bad(`Las cuotas de gracia (${grace}) deben ser menos que el total de cuotas (${n})`);
  if (!['interest_only', 'total'].includes(loan.grace_type || 'interest_only')) throw bad('Tipo de gracia inválido');
  if (!['nominal', 'efectiva'].includes(loan.rate_type || 'nominal')) throw bad('Tipo de tasa inválido');
  return n;
}

/**
 * Tabla de amortización completa. No toca la base de datos.
 *
 * Sistemas:
 *  - frances: cuota fija (capital + interés) después de la gracia;
 *  - aleman: abono a capital constante, interés sobre el saldo (cuota decreciente);
 *  - americano: solo intereses; todo el capital en la última cuota.
 * Gracia (primeras `grace_periods` cuotas):
 *  - interest_only: se pagan solo los intereses;
 *  - total: no se paga nada; el interés se capitaliza (principal_amount
 *    negativo = aumento del saldo; el asiento lo lleva al pasivo).
 * La última cuota cierra el saldo exacto (absorbe redondeos).
 *
 * @param {object} loan - { principal_amount, annual_interest_rate, term_months, first_payment_date,
 *   amortization_system?, payment_frequency_months?, rate_type?, grace_periods?, grace_type? }
 */
function computeAmortizationSchedule(loan) {
  const n = validateLoanTerms(loan);
  const system = loan.amortization_system || 'frances';
  const f = Number(loan.payment_frequency_months || 1);
  const grace = Number(loan.grace_periods || 0);
  const graceType = loan.grace_type || 'interest_only';
  const r = periodRate(loan.annual_interest_rate, f, loan.rate_type || 'nominal');
  const firstDate = new Date(loan.first_payment_date);

  const schedule = [];
  let balance = round2(Number(loan.principal_amount));
  const push = (k, principalPortion, interest, balanceAfter) => {
    schedule.push({
      installment_number: k,
      due_date: toDateOnlyString(addMonthsClamped(firstDate, (k - 1) * f)),
      principal_amount: round2(principalPortion),
      interest_amount: round2(interest),
      total_amount: round2(principalPortion + interest),
      balance_after: round2(balanceAfter),
    });
  };

  // Gracia
  for (let k = 1; k <= grace; k++) {
    const interest = round2(balance * r);
    if (graceType === 'total') {
      // Capitalizado: no hay pago; el saldo crece en el interés.
      const after = round2(balance + interest);
      schedule.push({
        installment_number: k,
        due_date: toDateOnlyString(addMonthsClamped(firstDate, (k - 1) * f)),
        principal_amount: -interest,
        interest_amount: interest,
        total_amount: 0,
        balance_after: after,
      });
      balance = after;
    } else {
      push(k, 0, interest, balance);
    }
  }

  // Amortización sobre el saldo después de la gracia
  const m = n - grace;
  let payment = 0;
  if (system === 'frances') payment = r === 0 ? round2(balance / m) : round2((balance * r) / (1 - Math.pow(1 + r, -m)));
  const constantPrincipal = round2(balance / m);

  for (let j = 1; j <= m; j++) {
    const k = grace + j;
    const interest = round2(balance * r);
    let principalPortion;
    if (j === m) principalPortion = balance; // cierra exacto
    else if (system === 'frances') principalPortion = round2(payment - interest);
    else if (system === 'aleman') principalPortion = constantPrincipal;
    else principalPortion = 0; // americano
    const after = j === m ? 0 : round2(balance - principalPortion);
    push(k, principalPortion, interest, after);
    balance = after;
  }

  return schedule;
}

/**
 * Compatibilidad: tabla en sistema francés (cuota fija), mensual y nominal.
 */
function computeFrenchAmortizationSchedule(loan) {
  return computeAmortizationSchedule({ ...loan, amortization_system: 'frances', payment_frequency_months: 1, rate_type: 'nominal', grace_periods: 0 });
}

/**
 * Genera y guarda la tabla de amortización completa de un crédito recién
 * creado. Se llama una sola vez, dentro de la misma transacción de
 * creación del Loan.
 */
async function generateAmortizationSchedule(loan, tenantId, transaction) {
  const { LoanInstallment } = require('../../models');

  const schedule = computeAmortizationSchedule(loan);
  const rows = schedule.map((row) => ({ ...row, tenant_id: tenantId, loan_id: loan.id }));

  return LoanInstallment.bulkCreate(rows, { transaction });
}

/**
 * Marca 'vencida' cualquier cuota 'pendiente' cuyo due_date ya pasó.
 * Corrido por el job diario "loan-installments-overdue-check"
 * (jobs/scheduler.js). Solo actualiza el status -- no genera ningún
 * asiento (el asiento del pago solo se genera cuando de verdad se paga).
 */
async function flagOverdueInstallments() {
  const { LoanInstallment } = require('../../models');
  const { Op } = require('sequelize');

  const today = toDateOnlyString(new Date());
  const [count] = await LoanInstallment.update(
    { status: 'vencida' },
    { where: { status: 'pendiente', due_date: { [Op.lt]: today } } }
  );
  return count;
}

module.exports = {
  computeAmortizationSchedule,
  computeFrenchAmortizationSchedule,
  validateLoanTerms,
  periodRate,
  SYSTEMS,
  FREQUENCIES,
  generateAmortizationSchedule,
  addMonthsClamped,
  toDateOnlyString,
  flagOverdueInstallments,
};
