// backend/src/services/workshop/workOrderBilling.js
//
// A nombre de quién se factura una OT. Por defecto, el propietario del
// vehículo (work_orders.customer_id). Si la OT tiene conductor distinto
// (driver_customer_id), el conductor: es quien trae el vehículo y paga. Se usa
// al generar el documento, al agrupar OT en una factura (mismo cliente =
// mismo cliente a facturar) y al pasar abonos a anticipo.
const { Op } = require('sequelize');

function billingCustomerId(order) {
  return order?.driver_customer_id || order?.customer_id || null;
}

// Ficha del cliente a facturar, si la OT se cargó con los includes
// `customer` y `driver`.
function billingCustomer(order) {
  return order?.driver_customer_id ? (order.driver || null) : (order?.customer || null);
}

// `where` de WorkOrder: OT que se facturan a este cliente.
function billedToWhere(customerId) {
  return {
    [Op.or]: [
      { driver_customer_id: customerId },
      { driver_customer_id: null, customer_id: customerId },
    ],
  };
}

module.exports = { billingCustomerId, billingCustomer, billedToWhere };
