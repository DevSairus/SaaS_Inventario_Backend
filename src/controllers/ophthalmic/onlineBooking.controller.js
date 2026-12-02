// backend/src/controllers/ophthalmic/onlineBooking.controller.js
// Agendamiento en línea del consultorio: configuración por sede (interno) y
// la página pública /citas/:slug (sin sesión, con límite de peticiones).
const QRCode = require('qrcode');
const logger = require('../../config/logger');
const { runWithTenantSchema } = require('../../config/tenantContext');
const booking = require('../../services/ophthalmic/onlineBooking.service');

const fail = (res, error, fallback) => {
  if (error.status) return res.status(error.status).json({ success: false, message: error.message });
  logger.error(`${fallback}:`, error);
  return res.status(500).json({ success: false, message: fallback });
};

const isAdmin = (req) => ['admin', 'super_admin'].includes(req.user?.role);
const branchOf = (req) => (isAdmin(req) && (req.query.branch_id || req.body?.branch_id)) || req.branch_id || null;

const frontendBase = (req) => (process.env.FRONTEND_URL || req.get('origin') || '').split(',')[0].trim().replace(/\/$/, '');
const bookingUrl = (req, slug) => `${frontendBase(req)}/citas/${slug}`;

// ── Interno ────────────────────────────────────────────────────────────────

const getConfig = async (req, res) => {
  try {
    const branchId = branchOf(req);
    if (!branchId) return res.status(400).json({ success: false, message: 'Elige la sede' });
    const data = await booking.getConfig(req.tenant_id, branchId);
    return res.json({ success: true, data: { ...data, url: data.slug ? bookingUrl(req, data.slug) : null } });
  } catch (e) { return fail(res, e, 'Error al cargar el agendamiento en línea'); }
};

const saveConfig = async (req, res) => {
  try {
    const branchId = branchOf(req);
    if (!branchId) return res.status(400).json({ success: false, message: 'Elige la sede' });
    const data = await booking.saveConfig(req.tenant_id, branchId, req.body || {});
    return res.json({ success: true, message: 'Agendamiento en línea guardado', data: { ...data, url: data.slug ? bookingUrl(req, data.slug) : null } });
  } catch (e) { return fail(res, e, 'Error al guardar el agendamiento en línea'); }
};

// GET /online-booking/qr.png -- código QR del enlace (para imprimir o publicar).
const qr = async (req, res) => {
  try {
    const { Tenant } = require('../../models');
    const t = await Tenant.findByPk(req.tenant_id, { attributes: ['slug'] });
    if (!t?.slug) return res.status(400).json({ success: false, message: 'La empresa no tiene identificador público' });
    const png = await QRCode.toBuffer(bookingUrl(req, t.slug), { width: 800, margin: 2, errorCorrectionLevel: 'M' });
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Content-Disposition', `attachment; filename="agendar-cita-${t.slug}.png"`);
    return res.send(png);
  } catch (e) { return fail(res, e, 'Error al generar el código QR'); }
};

// ── Público ────────────────────────────────────────────────────────────────

const withSlug = (fn, fallback) => async (req, res) => {
  try {
    const resolved = await booking.resolveSlug(req.params.slug);
    if (!resolved) return res.status(404).json({ success: false, message: 'Consultorio no encontrado' });
    return await runWithTenantSchema(resolved.schemaName, () => fn(req, res, resolved));
  } catch (e) { return fail(res, e, fallback); }
};

const publicInfo = withSlug(async (req, res, r) => {
  res.json({ success: true, data: await booking.publicInfo(r) });
}, 'Error al cargar el consultorio');

const publicAvailability = withSlug(async (req, res, r) => {
  const data = await booking.availability(r.tenantId, req.params.branchId, {
    date: req.query.date, type: req.query.type, professionalId: req.query.professional_id || null,
  });
  res.json({ success: true, data });
}, 'Error al consultar la disponibilidad');

const publicBook = withSlug(async (req, res, r) => {
  const { appointment, token, patient } = await booking.book(r.tenantId, req.params.branchId, req.body || {}, { ip: req.ip });
  setImmediate(() => runWithTenantSchema(r.schemaName, () => booking.afterBooking(r.tenantId, appointment, patient)));
  res.status(201).json({ success: true, message: 'Cita agendada', data: { token } });
}, 'Error al agendar la cita');

const withToken = (fn, fallback) => async (req, res) => {
  try {
    const { resolveRecordSchemaByToken } = require('../../utils/publicTokenResolver');
    const token = String(req.params.token || '');
    const { UUID_RE } = require('../../utils/publicTokenResolver');
    if (!UUID_RE.test(token)) return res.status(404).json({ success: false, message: 'Cita no encontrada' });
    const resolved = await resolveRecordSchemaByToken({ table: 'oc_appointments', column: 'public_token', token });
    if (!resolved) return res.status(404).json({ success: false, message: 'Cita no encontrada' });
    return await runWithTenantSchema(resolved.schemaName, async () => {
      const { OcAppointment } = require('../../models/ophthalmic/OphthalmicModels');
      const a = await OcAppointment.findOne({ where: { public_token: token }, attributes: ['tenant_id'] });
      if (!a) return res.status(404).json({ success: false, message: 'Cita no encontrada' });
      return fn(req, res, a.tenant_id, token);
    });
  } catch (e) { return fail(res, e, fallback); }
};

const publicStatus = withToken(async (req, res, tenantId, token) => {
  res.json({ success: true, data: await booking.publicStatus(tenantId, token) });
}, 'Error al consultar la cita');

const publicCancel = withToken(async (req, res, tenantId, token) => {
  await booking.publicCancel(tenantId, token, req.body?.reason);
  res.json({ success: true, message: 'Cita cancelada', data: await booking.publicStatus(tenantId, token) });
}, 'Error al cancelar la cita');

module.exports = { getConfig, saveConfig, qr, publicInfo, publicAvailability, publicBook, publicStatus, publicCancel };
