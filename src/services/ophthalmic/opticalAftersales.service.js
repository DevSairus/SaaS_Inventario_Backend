// backend/src/services/ophthalmic/opticalAftersales.service.js
//
// Óptica, Fase 5 — seguimiento y posventa del pedido de gafas.
//
// - Seguimiento público por token (oo_orders.share_token, /gafas/:token).
//   Expone solo el estado, las fechas y la sede: NUNCA la fórmula, datos
//   clínicos, el documento ni los valores.
// - Aviso "tus gafas están listas" por WhatsApp al aprobar el control de
//   calidad (automático si la óptica lo activa) o a mano desde el pedido.
// - PDF del acta de entrega (confrontación de lo prescrito contra lo
//   dispensado, profesional que supervisa y quién recibe).
// - Posventa (oo_incidents, PV-000001): garantías, quejas, devoluciones,
//   ajustes e incidentes adversos. Bitácora de acciones, aviso al
//   laboratorio y, para incidentes adversos, plazo y registro del reporte
//   al INVIMA (data/ophthalmic/tecnovigilancia.js).

const { Op } = require('sequelize');
const PDFDocument = require('pdfkit');
const { sequelize } = require('../../config/database');
const {
  OoOrder, OoDelivery, OoIncident, OoQcInspection, INCIDENT_KINDS, INCIDENT_STATUSES, RESOLUTION_KINDS,
} = require('../../models/ophthalmic/OpticalModels');
const { OcPatient } = require('../../models/ophthalmic/OphthalmicModels');
const tecno = require('../../data/ophthalmic/tecnovigilancia');
const catalog = require('./opticalCatalog.service');

const httpError = (status, message) => Object.assign(new Error(message), { status });
const text = (v, max) => { const s = String(v ?? '').trim(); return s ? s.slice(0, max) : null; };
const todayStr = () => new Date(Date.now() - 5 * 3600 * 1000).toISOString().slice(0, 10);
const isDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));
const fullName = (p) => (p ? [p.first_name, p.second_name, p.first_last_name, p.second_last_name].filter(Boolean).join(' ') : null);
const capital = (s) => (s ? s.charAt(0) + s.slice(1).toLowerCase() : s);

const frontendUrl = () => (process.env.FRONTEND_URL || 'https://tu-app.vercel.app').replace(/\/$/, '');
const trackingUrl = (o) => `${frontendUrl()}/gafas/${o.share_token}`;

async function loadOrder(tenantId, id, branchId = null) {
  const o = await OoOrder.findOne({ where: { id, tenant_id: tenantId } });
  if (!o || (branchId && o.branch_id !== branchId)) throw httpError(404, 'Pedido no encontrado');
  return o;
}

// ── Seguimiento público ──────────────────────────────────────────────────────

const PUBLIC_STEPS = [
  { key: 'aprobado', label: 'Pedido confirmado', at: 'approved_at' },
  { key: 'pedido_lab', label: 'En el laboratorio', at: 'lab_ordered_at' },
  { key: 'recibido', label: 'Llegó del laboratorio, en revisión', at: 'received_at' },
  { key: 'calidad_ok', label: 'Listas para recoger', at: 'qc_passed_at' },
  { key: 'entregado', label: 'Entregadas', at: 'delivered_at' },
];
const STEP_ORDER = ['cotizado', 'aprobado', 'pedido_lab', 'recibido', 'calidad_ok', 'entregado'];
const PUBLIC_STATUS = {
  cotizado: 'Cotización pendiente de confirmar',
  aprobado: 'Pedido confirmado',
  pedido_lab: 'En el laboratorio',
  recibido: 'En revisión de calidad',
  calidad_ok: '¡Tus gafas están listas para recoger!',
  entregado: 'Entregadas',
  cancelado: 'Pedido cancelado',
};

/** Vista pública: estado, fechas y sede. Sin fórmula, documento ni valores. */
function publicView(o, { tenant, branch, patient }) {
  const reached = STEP_ORDER.indexOf(o.status);
  const steps = PUBLIC_STEPS
    .filter((s) => !(o.kind === 'solo_montura' && ['pedido_lab', 'recibido'].includes(s.key)))
    .map((s) => ({
      key: s.key,
      label: s.label,
      done: o.status !== 'cancelado' && reached >= STEP_ORDER.indexOf(s.key),
      // Solo la fecha (sin hora) y solo de los pasos cumplidos.
      date: o.status !== 'cancelado' && reached >= STEP_ORDER.indexOf(s.key) && o[s.at] ? new Date(o[s.at]).toISOString().slice(0, 10) : null,
    }));
  return {
    number: o.number,
    status: o.status,
    status_label: PUBLIC_STATUS[o.status],
    ready: o.status === 'calidad_ok',
    promised_date: ['entregado', 'cancelado'].includes(o.status) ? null : o.promised_date,
    patient_first_name: capital(patient?.first_name) || null,
    steps,
    branch: branch ? { name: branch.name, address: branch.address, city: branch.city, phone: branch.phone } : null,
    company: tenant ? {
      name: tenant.business_name || tenant.company_name, phone: tenant.phone, address: tenant.address,
      logo_url: tenant.logo_url, primary_color: tenant.primary_color || '#ea580c',
    } : null,
  };
}

async function publicTracking(token) {
  const { resolveRecordSchemaByToken } = require('../../utils/publicTokenResolver');
  const { runWithTenantSchema } = require('../../config/tenantContext');
  const resolved = await resolveRecordSchemaByToken({ table: 'oo_orders', column: 'share_token', token });
  if (!resolved) return null;
  return runWithTenantSchema(resolved.schemaName, async () => {
    const { Tenant, Branch } = require('../../models');
    const o = await OoOrder.findByPk(resolved.id);
    if (!o) return null;
    const [tenant, branch, patient] = await Promise.all([
      Tenant.findByPk(o.tenant_id, { attributes: ['company_name', 'business_name', 'phone', 'address', 'logo_url', 'primary_color'] }),
      Branch.findOne({ where: { id: o.branch_id }, attributes: ['name', 'address', 'city', 'phone'] }),
      OcPatient.findOne({ where: { id: o.patient_id }, attributes: ['first_name'] }),
    ]);
    return publicView(o, { tenant, branch, patient });
  });
}

// ── Aviso "tus gafas están listas" ───────────────────────────────────────────

async function readyMessage(tenantId, o) {
  const { Tenant, Branch } = require('../../models');
  const { eventTemplate } = require('../waEventTemplates');
  const [tenant, branch, patient] = await Promise.all([
    Tenant.findByPk(tenantId, { attributes: ['id', 'company_name', 'business_config'] }),
    Branch.findOne({ where: { id: o.branch_id }, attributes: ['name', 'address'] }),
    OcPatient.findOne({ where: { id: o.patient_id, tenant_id: tenantId }, attributes: ['first_name', 'mobile', 'phone'] }),
  ]);
  const name = capital(patient?.first_name) || 'paciente';
  const where = branch ? `${branch.name}${branch.address ? ` (${branch.address})` : ''}` : tenant.company_name;
  const url = trackingUrl(o);
  return {
    body: `Hola ${name}! Tus gafas del pedido *${o.number}* ya están listas en *${tenant.company_name}*.\n\nPuedes recogerlas en ${where}.\n\nSeguimiento: ${url}`,
    template: eventTemplate(tenant, 'oo_order_ready', [name, o.number, branch?.name || tenant.company_name], o.share_token),
    phone: patient?.mobile || patient?.phone || '',
    url,
  };
}

/** A mano desde el pedido: por WhatsApp conectado o, si no, enlace wa.me. */
async function notifyReady(tenantId, id, branchId, userId) {
  const o = await loadOrder(tenantId, id, branchId);
  if (o.status !== 'calidad_ok') throw httpError(409, 'Solo se avisa cuando el pedido pasó el control de calidad');
  const { deliverWhatsApp, FALLBACK } = require('../whatsappDelivery');
  const { body, template, phone } = await readyMessage(tenantId, o);
  const sent = String(phone).replace(/\D/g, '')
    ? await deliverWhatsApp({ tenantId, to: phone, body, template, userId: userId || null, source: 'oo_ready' })
    : { channel: 'wa_me', waLink: `https://wa.me/?text=${encodeURIComponent(body)}`, reason: FALLBACK.NOT_CONNECTED };
  await o.update({ ready_notified_at: new Date(), ready_notify_error: null });
  return sent;
}

/**
 * Automático al aprobar el control de calidad (si la óptica lo activa). Sin
 * wa.me: nadie lo abre. Nunca rompe el control de calidad; anota el error.
 */
async function notifyReadyAuto(tenantId, o) {
  try {
    const settings = await catalog.getSettings(tenantId);
    if (!settings.notify_ready_whatsapp || o.ready_notified_at) return null;
    const { deliverWhatsApp, FALLBACK } = require('../whatsappDelivery');
    const { body, template, phone } = await readyMessage(tenantId, o);
    if (!String(phone).replace(/\D/g, '')) {
      await o.update({ ready_notify_error: 'El paciente no tiene celular' });
      return null;
    }
    try {
      await deliverWhatsApp({ tenantId, to: phone, body, template, allowWaLink: false, source: 'oo_ready' });
      await o.update({ ready_notified_at: new Date(), ready_notify_error: null });
      return true;
    } catch (err) {
      const detail = {
        [FALLBACK.NOT_CONNECTED]: 'WhatsApp no está conectado',
        [FALLBACK.WINDOW_CLOSED]: 'Sin plantilla de WhatsApp para «Tus gafas están listas»',
      }[err.fallbackReason] || String(err.message || 'Error').slice(0, 240);
      await o.update({ ready_notify_error: detail });
      return false;
    }
  } catch (err) {
    console.error('[optical] aviso de gafas listas:', err.message);
    return null;
  }
}

// ── PDF del acta de entrega ──────────────────────────────────────────────────

const fmtD = (n) => (n === null || n === undefined || n === '' ? '—' : `${Number(n) > 0 ? '+' : ''}${Number(n).toFixed(2)}`);
const fmtV = (n, suffix = '') => (n === null || n === undefined || n === '' ? '—' : `${n}${suffix}`);
const fmtDate = (d) => new Date(d).toLocaleDateString('es-CO', { timeZone: 'America/Bogota', day: '2-digit', month: 'long', year: 'numeric' });
const fmtDateTime = (d) => new Date(d).toLocaleString('es-CO', { timeZone: 'America/Bogota', day: '2-digit', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' });

async function deliveryPdf(tenantId, id, branchId = null) {
  const { Tenant, Branch, Sale } = require('../../models');
  const o = await loadOrder(tenantId, id, branchId);
  const d = await OoDelivery.findOne({ where: { tenant_id: tenantId, order_id: o.id } });
  if (!d) throw httpError(404, 'El pedido aún no tiene acta de entrega');
  const [tenant, branch, patient, sale] = await Promise.all([
    Tenant.findByPk(tenantId, { attributes: ['company_name', 'business_name', 'tax_id', 'address', 'phone'] }),
    Branch.findOne({ where: { id: o.branch_id }, attributes: ['name', 'address', 'city'] }),
    OcPatient.findOne({ where: { id: o.patient_id, tenant_id: tenantId } }),
    d.sale_id ? Sale.findOne({ where: { id: d.sale_id, tenant_id: tenantId }, attributes: ['sale_number'] }) : null,
  ]);
  const c = d.confrontation || {};
  const sup = d.supervisor_snapshot || {};

  const doc = new PDFDocument({ size: 'LETTER', margin: 48, info: { Title: `Acta de entrega ${o.number}` } });
  const chunks = [];
  doc.on('data', (x) => chunks.push(x));
  const done = new Promise((resolve) => doc.on('end', () => resolve(Buffer.concat(chunks))));
  const W = doc.page.width - 96;
  const dark = '#111827';
  const gray = '#6b7280';

  doc.fillColor(dark).font('Helvetica-Bold').fontSize(14).text(tenant.business_name || tenant.company_name, 48, 48, { width: W * 0.6 });
  doc.font('Helvetica').fontSize(9).fillColor(gray)
    .text(`NIT ${tenant.tax_id || '—'}`, { width: W * 0.6 })
    .text([branch?.name, branch?.address, branch?.city].filter(Boolean).join(' · '), { width: W * 0.6 });
  doc.font('Helvetica-Bold').fontSize(12).fillColor(dark).text('ACTA DE ENTREGA DE GAFAS', 48 + W * 0.5, 48, { width: W * 0.5, align: 'right' });
  doc.font('Helvetica').fontSize(10).text(`Pedido ${o.number}`, { width: W * 0.5, align: 'right' })
    .fontSize(9).fillColor(gray).text(fmtDateTime(d.delivered_at), { width: W * 0.5, align: 'right' });
  if (sale) doc.text(`Factura ${sale.sale_number}`, { width: W * 0.5, align: 'right' });

  let y = 124;
  doc.moveTo(48, y).lineTo(48 + W, y).strokeColor('#e5e7eb').stroke();
  y += 10;
  const field = (label, value, x, yy, w) => {
    doc.font('Helvetica').fontSize(8).fillColor(gray).text(label, x, yy, { width: w });
    doc.font('Helvetica-Bold').fontSize(10).fillColor(dark).text(value || '—', x, yy + 10, { width: w });
  };
  const col = W / 3;
  field('Paciente', fullName(patient), 48, y, col * 2);
  field('Documento', patient ? `${patient.document_type} ${patient.document_number}` : '—', 48 + col * 2, y, col);
  y += 30;
  field('Fórmula', c.prescription_number, 48, y, col);
  field('Tipo de lente', c.dispensed?.tipo_lente || c.prescribed?.tipo_lente, 48 + col, y, col);
  field('Tratamientos', (c.dispensed?.tratamientos || []).join(', ') || c.prescribed?.filtro || 'Ninguno', 48 + col * 2, y, col);
  y += 30;
  field('Montura', c.frame, 48, y, W);
  y += 36;

  // Confrontación: prescrito vs. dispensado (medido en lensómetro)
  doc.font('Helvetica-Bold').fontSize(10).fillColor(dark).text('Confrontación de lo prescrito contra lo dispensado', 48, y);
  y += 16;
  const cols = [['Ojo', 50], ['', 80], ['Esfera', 70], ['Cilindro', 70], ['Eje', 60], ['Adición', 70]];
  const total = cols.reduce((s, [, w]) => s + w, 0);
  const scale = W / total;
  const drawRow = (cells, yy, bold) => {
    let x = 48;
    cells.forEach((t, i) => {
      const w = cols[i][1] * scale;
      doc.font(bold || i === 0 ? 'Helvetica-Bold' : 'Helvetica').fontSize(9).fillColor(dark).text(t, x + 2, yy + 5, { width: w - 4, align: 'center' });
      x += w;
    });
    doc.rect(48, yy, W, 20).strokeColor('#d1d5db').stroke();
  };
  drawRow(cols.map(([h]) => h), y, true);
  y += 20;
  for (const [eye, label] of [['od', 'OD'], ['oi', 'OI']]) {
    const p = c.prescribed?.[eye] || {};
    const m = c.dispensed?.[eye] || {};
    drawRow([label, 'Prescrito', fmtD(p.esfera), fmtD(p.cilindro), fmtV(p.eje, '°'), fmtD(p.adicion)], y, false);
    y += 20;
    drawRow(['', 'Dispensado', fmtD(m.esfera), fmtD(m.cilindro), fmtV(m.eje, '°'), fmtD(m.adicion)], y, false);
    y += 20;
  }
  y += 6;
  doc.font('Helvetica').fontSize(9).fillColor(gray)
    .text(`DP prescrita: ${fmtV(c.prescribed?.dp, ' mm')} · DP medida: ${fmtV(c.dispensed?.dp, ' mm')} · Control de calidad: ${c.qc_result === 'aprobado' ? 'aprobado' : (c.qc_result || 'no aplica')}`, 48, y, { width: W });
  y = doc.y + 14;

  doc.font('Helvetica-Bold').fontSize(10).fillColor(dark).text('Instrucciones de uso y cuidado entregadas', 48, y);
  doc.font('Helvetica').fontSize(9).fillColor(dark).text(d.instructions, 48, doc.y + 4, { width: W });
  y = doc.y + 14;

  const settings = await catalog.getSettings(tenantId);
  if (settings.warranty_months > 0) {
    const until = new Date(d.delivered_at);
    until.setMonth(until.getMonth() + settings.warranty_months);
    doc.font('Helvetica').fontSize(9).fillColor(gray)
      .text(`Garantía: ${settings.warranty_months} meses, hasta el ${fmtDate(until)}, por defectos de fabricación o montaje. No cubre rayones, golpes ni mal uso.`, 48, y, { width: W });
    y = doc.y + 10;
  }

  // Firmas
  y = Math.max(y + 30, 600);
  if (y > doc.page.height - 130) { doc.addPage(); y = 100; }
  const half = (W - 40) / 2;
  doc.moveTo(48, y).lineTo(48 + half, y).strokeColor(dark).stroke();
  doc.moveTo(88 + half, y).lineTo(88 + half * 2, y).stroke();
  doc.font('Helvetica-Bold').fontSize(9).fillColor(dark).text(d.receiver_name, 48, y + 4, { width: half });
  doc.font('Helvetica').fontSize(8).fillColor(gray)
    .text(`Recibe${d.receiver_relationship ? ` (${d.receiver_relationship})` : ''}${d.receiver_document ? ` · Doc. ${d.receiver_document}` : ''}`, 48, doc.y, { width: half });
  doc.font('Helvetica-Bold').fontSize(9).fillColor(dark).text(sup.name || '—', 88 + half, y + 4, { width: half });
  doc.font('Helvetica').fontSize(8).fillColor(gray)
    .text(`Supervisa la dispensación · ${sup.profession_label || ''}${sup.registration_number ? ` · Reg. ${sup.registration_number}` : ''}`, 88 + half, doc.y, { width: half });

  doc.font('Helvetica').fontSize(7).fillColor(gray)
    .text(`Acta generada por Pitbox · Pedido ${o.number} · Tolerancias de control: ${(await OoQcInspection.findOne({ where: { tenant_id: tenantId, order_id: o.id }, order: [['created_at', 'DESC']], attributes: ['tolerances_version'] }))?.tolerances_version || '—'}`,
      48, doc.page.height - 60, { width: W, align: 'center' });
  doc.end();
  return { buffer: await done, order: o };
}

// ── Posventa: garantías, quejas, devoluciones, ajustes e incidentes ──────────

const KIND_LABELS = {
  garantia: 'Garantía', queja: 'Queja o reclamo', devolucion: 'Devolución', ajuste: 'Ajuste o reparación', incidente_adverso: 'Incidente adverso',
};
const STATUS_LABELS = { abierto: 'Abierto', en_gestion: 'En gestión', resuelto: 'Resuelto', cerrado: 'Cerrado' };
const RESOLUTION_LABELS = {
  reproceso_lab: 'Reproceso del laboratorio', cambio: 'Cambio del producto', ajuste: 'Ajuste o reparación', reembolso: 'Devolución del dinero', sin_lugar: 'No procede', otro: 'Otra',
};

async function loadIncident(tenantId, id, branchId = null) {
  const x = await OoIncident.findOne({ where: { id, tenant_id: tenantId } });
  if (!x || (branchId && x.branch_id !== branchId)) throw httpError(404, 'Caso no encontrado');
  return x;
}

async function nextIncidentNumber(tenantId, transaction) {
  await sequelize.query('SELECT pg_advisory_xact_lock(hashtext(:k))', { replacements: { k: `oo_incident:${tenantId}` }, transaction });
  const last = await OoIncident.findOne({ where: { tenant_id: tenantId }, order: [['created_at', 'DESC']], attributes: ['number'], transaction });
  const n = last ? parseInt(String(last.number).replace(/\D/g, ''), 10) || 0 : 0;
  return `PV-${String(n + 1).padStart(6, '0')}`;
}

async function userName(userId) {
  if (!userId) return null;
  const { User } = require('../../models');
  const u = await User.findByPk(userId, { attributes: ['first_name', 'last_name'] });
  return u ? [u.first_name, u.last_name].filter(Boolean).join(' ') : null;
}

const actionEntry = async (userId, kind, detail) => ({ at: new Date().toISOString(), by: userId || null, by_name: await userName(userId), kind, text: detail });

/** Garantía hasta: fecha de entrega + meses de garantía de la óptica. */
async function warrantyUntilFor(tenantId, order) {
  if (!order?.delivered_at) return null;
  const settings = await catalog.getSettings(tenantId);
  if (!(settings.warranty_months > 0)) return null;
  const d = new Date(order.delivered_at);
  d.setMonth(d.getMonth() + settings.warranty_months);
  return d.toISOString().slice(0, 10);
}

function parseSeverity(kind, body) {
  if (kind !== 'incidente_adverso') return { severity: null, invima_reportable: false };
  const severity = ['serio', 'no_serio'].includes(body.severity) ? body.severity : null;
  if (!severity) throw httpError(400, 'Clasifica el incidente adverso: serio o no serio');
  return { severity, invima_reportable: true };
}

/**
 * body: { kind, order_id?, patient_id?, product_id?, device_description?,
 *         description, occurred_at, detected_at?, severity? (incidente adverso),
 *         responsible_user_id? }
 */
async function createIncident(tenantId, branchId, body, userId) {
  const kind = INCIDENT_KINDS.includes(body.kind) ? body.kind : null;
  if (!kind) throw httpError(400, 'Elige el tipo de caso');
  const description = text(body.description, 5000);
  if (!description || description.length < 10) throw httpError(400, 'Describe el caso (mínimo 10 caracteres)');
  const occurred = isDate(body.occurred_at) ? body.occurred_at : todayStr();
  const detected = isDate(body.detected_at) ? body.detected_at : todayStr();
  if (occurred > todayStr() || detected > todayStr()) throw httpError(400, 'Las fechas no pueden ser futuras');
  if (detected < occurred) throw httpError(400, 'La fecha de detección no puede ser anterior a la de ocurrencia');

  let order = null;
  let patientId = body.patient_id || null;
  if (body.order_id) {
    order = await OoOrder.findOne({ where: { id: body.order_id, tenant_id: tenantId } });
    if (!order) throw httpError(400, 'Pedido no encontrado');
    patientId = order.patient_id;
  }
  if (patientId && !(await OcPatient.findOne({ where: { id: patientId, tenant_id: tenantId }, attributes: ['id'] }))) throw httpError(400, 'Paciente no encontrado');
  if (!patientId && kind !== 'queja') throw httpError(400, 'Elige el pedido o el paciente');
  if (kind === 'garantia' && !order) throw httpError(400, 'La garantía se abre sobre un pedido entregado');
  if (kind === 'garantia' && order.status !== 'entregado') throw httpError(409, 'La garantía aplica a pedidos ya entregados');

  const { severity, invima_reportable } = parseSeverity(kind, body);
  const warrantyUntil = await warrantyUntilFor(tenantId, order);
  const branch = order?.branch_id || branchId;
  return sequelize.transaction(async (transaction) => OoIncident.create({
    tenant_id: tenantId,
    branch_id: branch,
    number: await nextIncidentNumber(tenantId, transaction),
    kind,
    patient_id: patientId,
    order_id: order?.id || null,
    lab_supplier_id: order?.lab_supplier_id || body.lab_supplier_id || null,
    product_id: body.product_id || null,
    device_description: text(body.device_description, 255),
    description,
    occurred_at: occurred,
    detected_at: detected,
    warranty_until: warrantyUntil,
    // Propuesta: dentro del plazo de garantía. Quien gestiona la confirma o la cambia.
    warranty_applies: kind === 'garantia' ? Boolean(warrantyUntil && detected <= warrantyUntil) : null,
    severity,
    invima_reportable,
    invima_deadline: invima_reportable ? tecno.deadlineFor(severity, detected) : null,
    responsible_user_id: body.responsible_user_id || userId,
    actions: [await actionEntry(userId, 'apertura', `Caso abierto: ${KIND_LABELS[kind]}`)],
    created_by: userId,
  }, { transaction }));
}

/** Bitácora: cada gestión queda con fecha y quién la hizo (no se edita ni se borra). */
async function addAction(tenantId, id, branchId, body, userId) {
  const x = await loadIncident(tenantId, id, branchId);
  if (x.status === 'cerrado') throw httpError(409, 'El caso está cerrado');
  const t = text(body?.text, 2000);
  if (!t) throw httpError(400, 'Escribe la gestión realizada');
  const patch = { actions: [...(x.actions || []), await actionEntry(userId, 'gestion', t)] };
  if (x.status === 'abierto') patch.status = 'en_gestion';
  await x.update(patch);
  return x;
}

/** Datos que se ajustan durante la gestión (no la descripción original). */
async function updateIncident(tenantId, id, branchId, body, userId) {
  const x = await loadIncident(tenantId, id, branchId);
  if (x.status === 'cerrado') throw httpError(409, 'El caso está cerrado');
  const patch = {};
  const notes = [];
  if (body.warranty_applies !== undefined && x.kind === 'garantia') {
    const v = body.warranty_applies === true || body.warranty_applies === 'true';
    if (v !== x.warranty_applies) { patch.warranty_applies = v; notes.push(v ? 'Garantía: aplica' : 'Garantía: no aplica'); }
  }
  if (body.severity !== undefined && x.kind === 'incidente_adverso') {
    if (!['serio', 'no_serio'].includes(body.severity)) throw httpError(400, 'Severidad inválida');
    if (body.severity !== x.severity) {
      patch.severity = body.severity;
      patch.invima_deadline = tecno.deadlineFor(body.severity, x.detected_at);
      notes.push(`Clasificado como ${body.severity === 'serio' ? 'serio' : 'no serio'}`);
    }
  }
  if (body.responsible_user_id !== undefined && body.responsible_user_id !== x.responsible_user_id) {
    patch.responsible_user_id = body.responsible_user_id || null;
    notes.push(`Responsable: ${(await userName(body.responsible_user_id)) || 'sin asignar'}`);
  }
  if (body.lab_notified_at !== undefined) {
    if (body.lab_notified_at && !isDate(body.lab_notified_at)) throw httpError(400, 'Fecha de aviso al laboratorio inválida');
    patch.lab_notified_at = body.lab_notified_at || null;
    if (body.lab_notified_at) notes.push(`Laboratorio avisado el ${body.lab_notified_at}`);
  }
  if (body.invima_reported_at !== undefined || body.invima_report_reference !== undefined) {
    if (!x.invima_reportable) throw httpError(400, 'Solo los incidentes adversos se reportan al INVIMA');
    const at = body.invima_reported_at || null;
    if (at && !isDate(at)) throw httpError(400, 'Fecha de reporte inválida');
    if (at && at > todayStr()) throw httpError(400, 'La fecha de reporte no puede ser futura');
    patch.invima_reported_at = at;
    patch.invima_report_reference = text(body.invima_report_reference, 80);
    if (at) notes.push(`Reportado al INVIMA el ${at}${patch.invima_report_reference ? ` (${patch.invima_report_reference})` : ''}`);
  }
  if (!Object.keys(patch).length) return x;
  if (notes.length) patch.actions = [...(x.actions || []), await actionEntry(userId, 'cambio', notes.join(' · '))];
  if (x.status === 'abierto') patch.status = 'en_gestion';
  await x.update(patch);
  return x;
}

/** Resolver (con la solución) y cerrar. Un incidente adverso no cierra sin reporte al INVIMA. */
async function resolveIncident(tenantId, id, branchId, body, userId) {
  const x = await loadIncident(tenantId, id, branchId);
  if (['resuelto', 'cerrado'].includes(x.status)) throw httpError(409, 'El caso ya está resuelto');
  const kind = RESOLUTION_KINDS.includes(body?.resolution_kind) ? body.resolution_kind : null;
  if (!kind) throw httpError(400, 'Elige cómo se resolvió');
  const resolution = text(body?.resolution, 4000);
  if (!resolution || resolution.length < 5) throw httpError(400, 'Describe la solución dada al paciente');
  await x.update({
    status: 'resuelto', resolution_kind: kind, resolution,
    actions: [...(x.actions || []), await actionEntry(userId, 'resuelto', `${RESOLUTION_LABELS[kind]}: ${resolution}`)],
  });
  return x;
}

async function closeIncident(tenantId, id, branchId, userId) {
  const x = await loadIncident(tenantId, id, branchId);
  if (x.status !== 'resuelto') throw httpError(409, 'Primero registra la solución');
  if (x.invima_reportable && !x.invima_reported_at) throw httpError(409, 'Registra el reporte al INVIMA antes de cerrar el incidente adverso');
  await x.update({
    status: 'cerrado', closed_at: new Date(),
    actions: [...(x.actions || []), await actionEntry(userId, 'cierre', 'Caso cerrado')],
  });
  return x;
}

function incidentDto(x, extra = {}) {
  const today = todayStr();
  const pendingReport = x.invima_reportable && !x.invima_reported_at;
  return {
    ...x,
    kind_label: KIND_LABELS[x.kind],
    status_label: STATUS_LABELS[x.status],
    resolution_label: x.resolution_kind ? RESOLUTION_LABELS[x.resolution_kind] : null,
    severity_label: x.severity ? tecno.SEVERITY_LABELS[x.severity] : null,
    invima_pending: pendingReport,
    invima_overdue: Boolean(pendingReport && x.invima_deadline && x.invima_deadline < today),
    ...extra,
  };
}

async function listIncidents(tenantId, { branchId = null, status = null, kind = null, orderId = null, patientId = null, search = '' } = {}) {
  const { Supplier } = require('../../models');
  const where = { tenant_id: tenantId };
  if (branchId) where.branch_id = branchId;
  if (status === 'abiertos') where.status = { [Op.in]: ['abierto', 'en_gestion'] };
  else if (status && INCIDENT_STATUSES.includes(status)) where.status = status;
  if (kind && INCIDENT_KINDS.includes(kind)) where.kind = kind;
  if (orderId) where.order_id = orderId;
  if (patientId) where.patient_id = patientId;
  const q = String(search || '').trim();
  if (q) where[Op.or] = [{ number: { [Op.iLike]: `%${q}%` } }, { description: { [Op.iLike]: `%${q}%` } }];
  const rows = await OoIncident.findAll({
    where,
    include: [
      { model: OcPatient, as: 'patient', attributes: ['id', 'first_name', 'second_name', 'first_last_name', 'second_last_name', 'document_type', 'document_number'], required: false },
      { model: OoOrder, as: 'order', attributes: ['id', 'number'], required: false },
      { model: Supplier, as: 'lab', attributes: ['id', 'name', 'business_name'], required: false },
    ],
    order: [['created_at', 'DESC']],
    limit: 300,
  });
  return rows.map((r) => {
    const x = r.get({ plain: true });
    const { actions, ...rest } = x;
    return incidentDto(rest, {
      patient_name: fullName(x.patient),
      order_number: x.order?.number || null,
      lab_name: x.lab ? (x.lab.business_name || x.lab.name) : null,
      actions_count: (actions || []).length,
    });
  });
}

async function getIncident(tenantId, id) {
  const { Supplier, Product, User } = require('../../models');
  const x = (await loadIncident(tenantId, id)).get({ plain: true });
  const [patient, order, lab, product, responsible] = await Promise.all([
    x.patient_id ? OcPatient.findOne({ where: { id: x.patient_id, tenant_id: tenantId } }) : null,
    x.order_id ? OoOrder.findOne({ where: { id: x.order_id, tenant_id: tenantId }, attributes: ['id', 'number', 'status', 'delivered_at', 'lens_spec', 'frame_description', 'reprocess_count'] }) : null,
    x.lab_supplier_id ? Supplier.findOne({ where: { id: x.lab_supplier_id, tenant_id: tenantId }, attributes: ['id', 'name', 'business_name', 'phone', 'email'] }) : null,
    x.product_id ? Product.findOne({ where: { id: x.product_id, tenant_id: tenantId }, attributes: ['id', 'name', 'sku'] }) : null,
    x.responsible_user_id ? User.findByPk(x.responsible_user_id, { attributes: ['id', 'first_name', 'last_name'] }) : null,
  ]);
  return incidentDto(x, {
    patient: patient ? { id: patient.id, full_name: fullName(patient), document: `${patient.document_type} ${patient.document_number}`, mobile: patient.mobile || patient.phone || null } : null,
    order: order ? order.get({ plain: true }) : null,
    lab: lab ? { id: lab.id, name: lab.business_name || lab.name, phone: lab.phone, email: lab.email } : null,
    product: product ? product.get({ plain: true }) : null,
    responsible: responsible ? { id: responsible.id, name: [responsible.first_name, responsible.last_name].filter(Boolean).join(' ') } : null,
    tecnovigilancia_version: tecno.VERSION,
  });
}

module.exports = {
  trackingUrl, publicView, publicTracking, notifyReady, notifyReadyAuto, deliveryPdf,
  createIncident, addAction, updateIncident, resolveIncident, closeIncident, listIncidents, getIncident,
  KIND_LABELS, STATUS_LABELS, RESOLUTION_LABELS,
};
