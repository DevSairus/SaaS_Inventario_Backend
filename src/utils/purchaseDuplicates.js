// backend/src/utils/purchaseDuplicates.js
//
// ¿Esta factura de proveedor ya está registrada como compra?
//
// La numeración de las facturas la pone cada proveedor: dos proveedores
// pueden tener la misma "FE3739". Antes se comparaba solo el número (en la
// importación ZIP/XML, al registrar la factura y en el índice único de la
// base), y la factura de un proveedor quedaba bloqueada porque otro ya tenía
// ese número ("ya existe" sin que estuviera en Compras). Ahora es duplicada si:
//   - tiene el mismo CUFE (único en la DIAN), o
//   - tiene el mismo número de factura y es del mismo proveedor (por id o,
//     si el proveedor aún no existe en Pitbox, por su NIT).
// Ver la migración 2026120404-purchase-invoice-unique-per-supplier.js.
const { Op } = require('sequelize');

/**
 * @param {object} p
 * @param {string} p.tenantId
 * @param {string} [p.invoiceNumber]
 * @param {string} [p.supplierId]   proveedor ya resuelto
 * @param {string} [p.supplierTaxId] NIT del proveedor (importación, antes de crearlo)
 * @param {string} [p.cufe]
 * @param {string} [p.excludeId]    compra que se está editando
 * @returns {Promise<Purchase|null>} la compra con la que choca (con su proveedor)
 */
async function findDuplicateInvoice({ tenantId, invoiceNumber, supplierId, supplierTaxId, cufe, excludeId, transaction }) {
  const { Purchase, Supplier } = require('../models');
  const number = String(invoiceNumber || '').trim();
  const include = [{ model: Supplier, as: 'supplier', attributes: ['id', 'name', 'tax_id'] }];
  const notSelf = excludeId ? { id: { [Op.ne]: excludeId } } : {};

  if (cufe) {
    const byCufe = await Purchase.findOne({ where: { tenant_id: tenantId, cufe, ...notSelf }, include, transaction });
    if (byCufe) return byCufe;
  }
  if (!number) return null;

  let ids = supplierId ? [supplierId] : [];
  const nit = String(supplierTaxId || '').replace(/\D/g, '');
  if (!ids.length && nit) {
    const suppliers = await Supplier.findAll({ where: { tenant_id: tenantId }, attributes: ['id', 'tax_id'], transaction });
    // Mismo NIT, guardado con o sin el dígito de verificación.
    ids = suppliers.filter((s) => {
      const d = String(s.tax_id || '').replace(/\D/g, '');
      return d === nit || (d.length === nit.length + 1 && d.startsWith(nit)) || (nit.length === d.length + 1 && nit.startsWith(d));
    }).map((s) => s.id);
  }
  // Sin proveedor conocido no se puede saber si es la misma factura.
  if (!ids.length) return null;
  return Purchase.findOne({ where: { tenant_id: tenantId, invoice_number: number, supplier_id: ids, ...notSelf }, include, transaction });
}

/** Mensaje para el usuario cuando choca. */
function duplicateMessage(dup) {
  const who = dup.supplier?.name ? ` de ${dup.supplier.name}` : '';
  return `Esa factura${who} ya está registrada en la compra ${dup.purchase_number}`;
}

module.exports = { findDuplicateInvoice, duplicateMessage };
