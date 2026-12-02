// backend/src/services/ophthalmic/invokeController.js
// Ejecuta un controlador Express sin HTTP y devuelve { statusCode, body }.
// Mismo patrón que services/sales/recurringInvoices.service.js: el consultorio
// y la óptica crean ventas, compras y anticipos con los controladores de
// siempre, así impuestos, numeración, asientos, caja y cartera no se duplican.

function invoke(controllerFn, req) {
  return new Promise((resolve) => {
    const res = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json(body) { resolve({ statusCode: this.statusCode, body }); },
      setHeader() {},
      send(body) { resolve({ statusCode: this.statusCode, body }); },
    };
    Promise.resolve(controllerFn(req, res)).catch((err) => resolve({ statusCode: 500, body: { success: false, message: err.message } }));
  });
}

/** req mínimo para los controladores: empresa, usuario y sede. */
function baseRequest({ tenantId, user, branchId }) {
  return {
    tenant_id: tenantId,
    user: { id: user.id, role: user.role, tenant_id: tenantId },
    user_id: user.id,
    branch_id: branchId,
    params: {},
    query: {},
    headers: {},
    ip: user.ip || null,
  };
}

module.exports = { invoke, baseRequest };
