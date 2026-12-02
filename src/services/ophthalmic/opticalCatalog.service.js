// backend/src/services/ophthalmic/opticalCatalog.service.js
// Óptica, Fase 4: configuración, laboratorios proveedores y catálogo óptico.
//
// - El catálogo es el inventario de siempre: monturas, lentes de stock, lentes
//   de contacto, soluciones y accesorios son productos con una ficha óptica
//   (oo_product_profiles). El IVA de cada uno lo decide su producto: los
//   lentes (90.01.30/40/50) son excluidos, las monturas están gravadas
//   (Concepto DIAN 627 de 2024); al crear desde aquí se proponen esos valores.
// - Los lentes formulados que fabrica el laboratorio se compran y se venden
//   con UN producto por empresa ("Lentes oftálmicos formulados", IVA
//   excluido, con inventario): la compra al laboratorio lo entra y la entrega
//   lo saca. Su costo es el promedio ponderado de Pitbox, no el de cada pedido
//   (el costo real de cada pedido queda en el pedido: lens_cost).
// - Un laboratorio es un proveedor con perfil: certificado de capacidad de
//   producción del INVIMA y su vencimiento. Sin certificado vigente no se le
//   hace pedido (Decreto 1030 de 2007: solo venden a prestadores habilitados
//   laboratorios certificados).
const { Op } = require('sequelize');
const { OoSettings, OoLabProfile, OoProductProfile, PRODUCT_KINDS } = require('../../models/ophthalmic/OpticalModels');

const httpError = (status, message) => Object.assign(new Error(message), { status });
const text = (v, max) => { const s = String(v ?? '').trim(); return s ? s.slice(0, max) : null; };
const todayStr = () => new Date(Date.now() - 5 * 3600 * 1000).toISOString().slice(0, 10);

const KIND_LABELS = { montura: 'Montura', lente_stock: 'Lente de stock', lente_contacto: 'Lente de contacto', solucion: 'Solución', accesorio: 'Accesorio' };
// IVA propuesto al crear un producto desde la óptica (el contador lo puede cambiar en Inventario).
const DEFAULT_IVA = { montura: 'gravado', lente_stock: 'excluido', lente_contacto: 'excluido', solucion: 'gravado', accesorio: 'gravado' };

const taxFields = (status) => (status === 'excluido'
  ? { has_tax: false, tax_percentage: 0, tax_config: { iva_status: 'excluido', iva: { enabled: false, rate: 0 }, inc: { enabled: false, rate: 0 }, ica: { enabled: false, rate: 0 } } }
  : { has_tax: true, tax_percentage: 19, tax_config: { iva_status: 'gravado', iva: { enabled: true, rate: 19 }, inc: { enabled: false, rate: 0 }, ica: { enabled: false, rate: 0 } } });

const ivaStatusOf = (p) => (p?.has_tax === false || p?.tax_config?.iva_status === 'excluido' ? 'excluido' : p?.tax_config?.iva_status || 'gravado');

async function uniqueSku(Product, base, transaction) {
  let sku = base.slice(0, 46);
  for (let i = 2; await Product.findOne({ where: { sku }, attributes: ['id'], transaction }); i++) sku = `${base.slice(0, 43)}-${i}`;
  return sku;
}

// ── Configuración ────────────────────────────────────────────────────────────

/** Configuración de la óptica; crea el producto de lentes formulados si falta. */
async function getSettings(tenantId) {
  const { Product } = require('../../models');
  let s = await OoSettings.findOne({ where: { tenant_id: tenantId } });
  if (!s) s = await OoSettings.create({ tenant_id: tenantId });
  let lens = s.lens_product_id ? await Product.findOne({ where: { id: s.lens_product_id, tenant_id: tenantId } }) : null;
  if (!lens) {
    lens = await Product.create({
      tenant_id: tenantId,
      sku: await uniqueSku(Product, 'OPT-LENTES-FORMULADOS'),
      name: 'Lentes oftálmicos formulados (par)',
      description: 'Lentes sobre medida comprados al laboratorio para cada pedido de gafas. Excluidos de IVA (ET art. 424, 90.01.40/50). Creado por la óptica.',
      product_type: 'simple',
      unit_of_measure: 'unit',
      track_inventory: true,
      allow_negative_stock: false,
      current_stock: 0, reserved_stock: 0, available_stock: 0, average_cost: 0, min_stock: 0,
      is_active: true,
      price_includes_tax: false,
      ...taxFields('excluido'),
      base_price: 0,
      sale_price: 0,
    });
    await s.update({ lens_product_id: lens.id });
  }
  return { ...s.get({ plain: true }), lens_product: { id: lens.id, name: lens.name, sku: lens.sku, iva_status: ivaStatusOf(lens) } };
}

async function saveSettings(tenantId, body) {
  await getSettings(tenantId);
  const s = await OoSettings.findOne({ where: { tenant_id: tenantId } });
  const v = {};
  if (body.min_deposit_percent !== undefined) {
    const pct = Number(body.min_deposit_percent);
    if (!Number.isInteger(pct) || pct < 0 || pct > 100) throw httpError(400, 'El abono mínimo debe estar entre 0 y 100 %');
    v.min_deposit_percent = pct;
  }
  // Fase 5: aviso automático de "gafas listas" y garantía estándar.
  if (body.notify_ready_whatsapp !== undefined) v.notify_ready_whatsapp = body.notify_ready_whatsapp === true || body.notify_ready_whatsapp === 'true';
  if (body.warranty_months !== undefined) {
    const m = Number(body.warranty_months);
    if (!Number.isInteger(m) || m < 0 || m > 60) throw httpError(400, 'La garantía debe estar entre 0 y 60 meses');
    v.warranty_months = m;
  }
  await s.update(v);
  return getSettings(tenantId);
}

// ── Laboratorios ─────────────────────────────────────────────────────────────

function certificateStatus(p) {
  if (!p?.certificate_number || !p?.certificate_expires_at) return 'sin_certificado';
  if (p.certificate_expires_at < todayStr()) return 'vencido';
  const days = (new Date(`${p.certificate_expires_at}T12:00:00Z`) - new Date(`${todayStr()}T12:00:00Z`)) / 86400000;
  return days <= 30 ? 'por_vencer' : 'vigente';
}

const labDto = (supplier, p) => ({
  supplier_id: supplier.id,
  name: supplier.business_name || supplier.name,
  tax_id: supplier.tax_id,
  is_lab: Boolean(p?.is_active),
  certificate_number: p?.certificate_number || null,
  certificate_issued_at: p?.certificate_issued_at || null,
  certificate_expires_at: p?.certificate_expires_at || null,
  typical_days: p?.typical_days ?? null,
  notes: p?.notes || null,
  certificate_status: p ? certificateStatus(p) : null,
});

/** Proveedores marcados como laboratorio (o todos, para marcarlos). */
async function listLabs(tenantId, { all = false, search = '' } = {}) {
  const { Supplier } = require('../../models');
  const profiles = await OoLabProfile.findAll({ where: { tenant_id: tenantId } });
  const byId = new Map(profiles.map((p) => [p.supplier_id, p]));
  const where = { tenant_id: tenantId };
  if (!all) where.id = profiles.filter((p) => p.is_active).map((p) => p.supplier_id);
  const q = String(search || '').trim();
  if (q) where[Op.or] = [{ name: { [Op.iLike]: `%${q}%` } }, { business_name: { [Op.iLike]: `%${q}%` } }, { tax_id: { [Op.iLike]: `%${q}%` } }];
  const suppliers = await Supplier.findAll({ where, attributes: ['id', 'name', 'business_name', 'tax_id'], order: [['name', 'ASC']], limit: all ? 50 : 500 });
  return suppliers.map((s) => labDto(s, byId.get(s.id)));
}

async function saveLab(tenantId, supplierId, body) {
  const { Supplier } = require('../../models');
  const supplier = await Supplier.findOne({ where: { id: supplierId, tenant_id: tenantId }, attributes: ['id', 'name', 'business_name', 'tax_id'] });
  if (!supplier) throw httpError(404, 'Proveedor no encontrado');
  const dateOrNull = (v, label) => {
    const d = text(v, 10);
    if (d && !/^\d{4}-\d{2}-\d{2}$/.test(d)) throw httpError(400, `${label} inválida`);
    return d;
  };
  const days = body.typical_days === '' || body.typical_days == null ? null : Number(body.typical_days);
  if (days !== null && (!Number.isInteger(days) || days < 0 || days > 120)) throw httpError(400, 'Días de entrega: entre 0 y 120');
  const values = {
    certificate_number: text(body.certificate_number, 60),
    certificate_issued_at: dateOrNull(body.certificate_issued_at, 'Fecha de expedición'),
    certificate_expires_at: dateOrNull(body.certificate_expires_at, 'Fecha de vencimiento'),
    typical_days: days,
    is_active: body.is_lab === undefined ? true : body.is_lab === true,
    notes: text(body.notes, 2000),
  };
  const existing = await OoLabProfile.findOne({ where: { tenant_id: tenantId, supplier_id: supplierId } });
  const row = existing ? await existing.update(values) : await OoLabProfile.create({ tenant_id: tenantId, supplier_id: supplierId, ...values });
  return labDto(supplier, row);
}

/** Lanza 409 si el laboratorio no puede recibir pedidos (Decreto 1030). */
async function assertLabCanReceive(tenantId, supplierId) {
  const p = await OoLabProfile.findOne({ where: { tenant_id: tenantId, supplier_id: supplierId, is_active: true } });
  if (!p) throw httpError(409, 'El proveedor no está registrado como laboratorio (Óptica → Laboratorios)');
  const status = certificateStatus(p);
  if (status === 'sin_certificado') throw httpError(409, 'El laboratorio no tiene registrado su certificado de capacidad de producción: regístralo antes de hacerle pedidos');
  if (status === 'vencido') throw httpError(409, `El certificado de capacidad de producción del laboratorio venció el ${p.certificate_expires_at}: no se le pueden hacer pedidos`);
  return p;
}

// ── Catálogo ─────────────────────────────────────────────────────────────────

const productDto = (p, profile) => ({
  product_id: p.id,
  name: p.name,
  sku: p.sku,
  price: Number(p.sale_price || p.base_price || 0),
  stock: Number(p.current_stock || 0),
  track_inventory: p.track_inventory,
  iva_status: ivaStatusOf(p),
  is_active: p.is_active,
  kind: profile?.kind || null,
  kind_label: profile ? KIND_LABELS[profile.kind] : null,
  brand: profile?.brand || null,
  reference: profile?.reference || null,
  color: profile?.color || null,
  size: profile?.size || null,
  bridge: profile?.bridge || null,
  temple: profile?.temple || null,
  material: profile?.material || null,
  notes: profile?.notes || null,
});

async function listCatalog(tenantId, { kind = null, search = '', inStock = false, limit = 200 } = {}) {
  const { Product } = require('../../models');
  const where = { tenant_id: tenantId };
  if (kind) where.kind = kind;
  const profiles = await OoProductProfile.findAll({ where });
  if (!profiles.length) return [];
  const byProduct = new Map(profiles.map((p) => [p.product_id, p]));
  const pWhere = { tenant_id: tenantId, id: [...byProduct.keys()], is_active: true };
  const q = String(search || '').trim();
  if (q) {
    const matchProfiles = profiles.filter((p) => [p.brand, p.reference, p.color].some((v) => v && v.toLowerCase().includes(q.toLowerCase()))).map((p) => p.product_id);
    pWhere[Op.or] = [{ name: { [Op.iLike]: `%${q}%` } }, { sku: { [Op.iLike]: `%${q}%` } }, { barcode: q }, ...(matchProfiles.length ? [{ id: matchProfiles }] : [])];
  }
  if (inStock) pWhere.current_stock = { [Op.gt]: 0 };
  const products = await Product.findAll({ where: pWhere, order: [['name', 'ASC']], limit: Math.min(Number(limit) || 200, 500) });
  return products.map((p) => productDto(p, byProduct.get(p.id)));
}

function parseProfile(body) {
  if (!PRODUCT_KINDS.includes(body.kind)) throw httpError(400, 'Tipo de producto óptico inválido');
  return {
    kind: body.kind,
    brand: text(body.brand, 80),
    reference: text(body.reference, 80),
    color: text(body.color, 60),
    size: text(body.size, 20),
    bridge: text(body.bridge, 20),
    temple: text(body.temple, 20),
    material: text(body.material, 60),
    notes: text(body.notes, 2000),
  };
}

/** Ficha óptica de un producto existente del inventario. */
async function saveProfile(tenantId, productId, body) {
  const { Product } = require('../../models');
  const p = await Product.findOne({ where: { id: productId, tenant_id: tenantId } });
  if (!p) throw httpError(404, 'Producto no encontrado');
  const values = parseProfile(body);
  const existing = await OoProductProfile.findOne({ where: { tenant_id: tenantId, product_id: productId } });
  const row = existing ? await existing.update(values) : await OoProductProfile.create({ tenant_id: tenantId, product_id: productId, ...values });
  return productDto(p, row);
}

/** Crea el producto en el inventario con su ficha óptica e IVA propuesto. */
async function createProduct(tenantId, body) {
  const { Product } = require('../../models');
  const { sequelize } = require('../../config/database');
  const profile = parseProfile(body);
  const name = text(body.name, 200) || [KIND_LABELS[profile.kind], profile.brand, profile.reference, profile.color, profile.size && `${profile.size}${profile.bridge ? `□${profile.bridge}` : ''}`].filter(Boolean).join(' ');
  const price = Number(body.price);
  if (!(price >= 0)) throw httpError(400, 'Precio inválido');
  const cost = body.cost === undefined || body.cost === '' ? 0 : Number(body.cost);
  if (!(cost >= 0)) throw httpError(400, 'Costo inválido');
  const iva = ['gravado', 'excluido'].includes(body.iva_status) ? body.iva_status : DEFAULT_IVA[profile.kind];
  return sequelize.transaction(async (transaction) => {
    const sku = text(body.sku, 46) || await uniqueSku(Product, `OPT-${profile.kind.toUpperCase().replace('_', '-')}-${(profile.reference || profile.brand || 'X').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12)}`, transaction);
    if (await Product.findOne({ where: { sku }, attributes: ['id'], transaction })) throw httpError(409, `Ya existe un producto con la referencia ${sku}`);
    const p = await Product.create({
      tenant_id: tenantId,
      sku,
      barcode: text(body.barcode, 100),
      name,
      description: text(body.description, 2000),
      product_type: 'simple',
      unit_of_measure: 'unit',
      track_inventory: true,
      allow_negative_stock: false,
      current_stock: 0, reserved_stock: 0, available_stock: 0,
      average_cost: cost,
      min_stock: 0,
      is_active: true,
      price_includes_tax: false,
      ...taxFields(iva),
      base_price: price,
      sale_price: price,
    }, { transaction });
    const row = await OoProductProfile.create({ tenant_id: tenantId, product_id: p.id, ...profile }, { transaction });
    return productDto(p, row);
  });
}

module.exports = {
  getSettings, saveSettings, listLabs, saveLab, assertLabCanReceive, certificateStatus,
  listCatalog, saveProfile, createProduct, ivaStatusOf, KIND_LABELS, DEFAULT_IVA,
};
